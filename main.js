'use strict';

// adapter-core provides the ioBroker connection (states, objects, logs).
const utils = require('@iobroker/adapter-core');
// Roles/units for known Wiffi datapoints (temperature, lux, ...).
const stateExtensions = require('./state_extensions.json');
// node:net = TCP server; Wiffi devices send JSON to this port.
const net = require('node:net');

// Datagrams larger than this are discarded (protects the socket from garbage).
const maxBufferSize = 100000;

/**
 * Converts an IP into the channel ID: 10.1.30.10 → 10_1_30_10
 * Live object IDs depend on this rule and must stay unchanged.
 *
 * @param {string} ip IPv4 address of the Wiffi
 * @returns {string} ID-safe fragment
 */
function ipToId(ip) {
    return ip.replace(/[.\s]+/g, '_');
}

/**
 * Reverse of ipToId: 10_1_30_10 → 10.1.30.10
 *
 * @param {string} id Channel ID
 * @returns {string} IP
 */
function idToIp(id) {
    return id.replace(/[_\s]+/g, '.');
}

/**
 * Turns a Wiffi name into a valid state ID (dots, spaces, ... become _).
 *
 * @param {string} id Raw ID from the device
 * @returns {string} cleaned ID
 */
function cleanid(id) {
    return id.replace(/[!*?[\]"' .]/gi, '_');
}

/**
 * Casts the raw JSON value to the type expected by the state.
 *
 * @param {unknown} wiffiVal Value from the datagram
 * @param {string} [wiffiType] type field from the Wiffi
 * @returns {unknown} Value for setState
 */
function castWiffiValue(wiffiVal, wiffiType) {
    switch (wiffiType) {
        case 'boolean':
            // Some firmware versions send true/false as text.
            if (typeof wiffiVal === 'boolean') {
                return wiffiVal;
            }
            return wiffiVal === 'true';
        case 'number':
            return Number(wiffiVal);
        default:
            return wiffiVal;
    }
}

class WiffiWz extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] Options from js-controller
     */
    constructor(options) {
        super({
            ...options,
            name: 'wiffi-wz',
        });

        this.server = undefined;
        /** Prefix of all states of this instance, e.g. wiffi-wz.0.root. */
        this.adapterDbPrefix = '';
        /** IDs of writable states (buzzer, relay) that we subscribe to. */
        this.subscribedStates = [];
        /** Serializes socket datagrams so a shared buffer cannot be parsed twice. */
        this.socketDataQueue = Promise.resolve();

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Called when the databases are connected.
     * Subscribe existing actuators first, then sync config and start the socket.
     */
    async onReady() {
        this.adapterDbPrefix = `wiffi-wz.${this.instance}.root.`;

        try {
            // Read existing states so writable actuators work again after a restart.
            const objs = await this.getForeignObjectsAsync(`${this.adapterDbPrefix}*`);
            for (const id of Object.keys(objs)) {
                const obj = objs[id];
                if (obj && obj.common) {
                    this.checkAndSubscribe(idToIp(id.split('.')[3]), obj.common);
                }
            }
            await this.syncConfig();
            this.openSocket();
        } catch (err) {
            this.log.error(`Could not start adapter: ${err}`);
        }
    }

    /**
     * User switched an actuator in ioBroker (ack=false) → HTTP request to the Wiffi.
     *
     * @param {string} id State ID
     * @param {ioBroker.State | null | undefined} state New value
     */
    async onStateChange(id, state) {
        if (state && !state.ack && this.subscribedStates.includes(id)) {
            let actor = id.split('.')[id.split('.').length - 1];
            if (actor.split('_').length >= 2) {
                actor = actor.slice(actor.indexOf('_') + 1);
                await this.switchActor(idToIp(id.split('.')[3]), actor, state.val);
            }
        }
    }

    /**
     * Object changes are unused for now; debug log only.
     *
     * @param {string} id Object ID
     * @param {ioBroker.Object | null | undefined} obj New object
     */
    onObjectChange(id, obj) {
        this.log.debug(`objectChange ${id} ${JSON.stringify(obj)}`);
    }

    /**
     * Adapter is stopping: close the socket and set the connection state to false.
     *
     * @param {() => void} callback Must always be called
     */
    onUnload(callback) {
        try {
            this.setState('info.connection', false, true);
            if (this.server) {
                this.log.info('Stopping adapter ...');
                this.server.close(() => {
                    this.log.debug('Server closed');
                    this.setState('info.connection', false, true);
                    this.log.info('Adapter stopped.');
                    callback();
                });
            } else {
                callback();
            }
        } catch (err) {
            this.log.error(`Error during unload: ${err}`);
            callback();
        }
    }

    /**
     * Opens the TCP server. Each Wiffi connection delivers JSON (often with a terminator).
     */
    openSocket() {
        const host = this.config.local_server_ip;
        const port = this.config.local_server_port;

        this.log.info(`Opening local server on ${host}:${port}`);
        let buffer = '';

        this.server = net.createServer(sock => {
            sock.on('data', data => {
                // Queue packets: the data handler must not overlap while states are written.
                this.socketDataQueue = this.socketDataQueue
                    .then(() =>
                        this.handleSocketData(
                            data,
                            () => buffer,
                            value => {
                                buffer = value;
                            },
                        ),
                    )
                    .catch(err => {
                        this.log.error(`Could not handle socket data: ${err}`);
                    });
            });
        });

        this.server.on('listening', () => {
            this.log.info(`Server listening on ${host}:${port}`);
            void this.setState('info.connection', true, true);
        });

        this.server.on('error', err => {
            this.log.error(`Error: ${err.message}`);
            void this.setState('info.connection', false, true);
        });

        this.server.listen(port, host);
    }

    /**
     * Collects TCP data, looks for a JSON object and updates the states.
     * Parser order stays as before so old firmware still works.
     * The buffer is cleared as soon as a datagram is complete, before states are written.
     *
     * @param {Buffer} data Raw data from the socket
     * @param {() => string} getBuffer Read the current buffer
     * @param {(value: string) => void} setBuffer Write the buffer
     */
    async handleSocketData(data, getBuffer, setBuffer) {
        let buffer = getBuffer();
        buffer += data.toString('utf8');

        // Unquoted nan would be invalid JSON.
        buffer = buffer.replaceAll(':nan', ':"nan"');
        buffer = buffer.replaceAll(":'nan'", ':"nan"');

        if (buffer.length > maxBufferSize) {
            this.log.warn(`JSON larger than allowed size of ${maxBufferSize}, clearing buffer`);
            this.log.debug(`Received datagram: ${buffer}`);
            setBuffer('');
            return;
        }

        let jsonContent;
        let bufferCond = buffer.replace(/\s/g, '').split('\u0003');
        for (let i = 0; i < bufferCond.length; i++) {
            try {
                jsonContent = JSON.parse(bufferCond[i].trim());
            } catch {
                // Incomplete, keep trying
            }
            if (jsonContent) {
                break;
            }
        }

        if (!jsonContent) {
            bufferCond = buffer.replace(/\s/g, '').split('\u0004');
            for (let i = 0; i < bufferCond.length; i++) {
                try {
                    jsonContent = JSON.parse(bufferCond[i].trim());
                } catch {
                    // Incomplete
                }
                if (jsonContent) {
                    break;
                }
            }
        }

        if (!jsonContent) {
            try {
                jsonContent = JSON.parse(bufferCond.trim());
            } catch {
                // No complete JSON yet
            }
        }

        if (!jsonContent) {
            const startpos = buffer.indexOf('{"modultyp"');
            const endpos = buffer.indexOf('}}');
            try {
                jsonContent = JSON.parse(buffer.substring(startpos, endpos + 2));
            } catch {
                // No match
            }
        }

        if (!jsonContent) {
            setBuffer(buffer);
            return;
        }

        // Clear before any await so a later packet cannot parse this datagram again.
        setBuffer('');

        this.log.debug(`Received JSON data from Wiffi. Full message: ${buffer}`);

        let ip;
        if (
            Object.prototype.hasOwnProperty.call(jsonContent, 'vars') &&
            Array.isArray(jsonContent.vars) &&
            jsonContent.vars.length > 0
        ) {
            const ipVar = jsonContent.vars.find(
                cvar => cvar.homematic_name && cvar.homematic_name.search(/_ip/i) !== -1,
            );
            ip = ipVar && Object.prototype.hasOwnProperty.call(ipVar, 'value') ? ipVar.value : null;
        }

        if (!ip) {
            this.log.error('Datagram error, could not find an ip!');
            return;
        }

        const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
        const wiffiInConfig = devices.filter(device => device.ip === ip);
        if (wiffiInConfig.length === 0) {
            this.log.warn(`Received data from unregistered Wiffi with ip ${ip}`);
        }

        try {
            await this.syncStates(ip, jsonContent);
            await this.updateStates(ip, jsonContent);
            this.log.debug(`Received states from Wiffi with ip ${ip} and states were updated successfully!`);
        } catch (err) {
            this.log.error(`Could not update states for ${ip}: ${err}`);
        }
    }

    /**
     * Syncs the admin device list with channels under root:
     * create new IPs, delete removed IPs.
     */
    async syncConfig() {
        try {
            const devices = await this.getDevicesAsync();
            const configDevices = Array.isArray(this.config.devices) ? this.config.devices : [];

            if (devices && devices.length) {
                for (let i = 0; i < devices.length; i++) {
                    const channels = await this.getChannelsOfAsync(devices[i].common.name);
                    const configToDelete = [];
                    const configToAdd = configDevices.map(device => device.ip);

                    if (channels) {
                        for (let j = 0; j < channels.length; j++) {
                            const channelIp = idToIp(channels[j]._id.split('.')[3]);
                            const wiffiInConfig = configDevices.filter(device => device.ip === channelIp);
                            if (!wiffiInConfig.length) {
                                configToDelete.push(channels[j]._id.split('.')[3]);
                            }
                        }
                    }

                    if (configToAdd.length) {
                        for (let r = 0; r < configDevices.length; r++) {
                            if (configDevices[r].ip && configToAdd.indexOf(configDevices[r].ip) !== -1) {
                                await this.createBasicStates(
                                    configDevices[r].name,
                                    configDevices[r].ip,
                                    configDevices[r].room,
                                );
                            }
                        }
                    }

                    for (let e = 0; e < configToDelete.length; e++) {
                        await this.deleteChannelFromEnumAsync('room', 'root', configToDelete[e]);
                        // recursive: true deletes the channel including all states below it.
                        await this.delObjectAsync(`root.${configToDelete[e]}`, { recursive: true });
                    }
                }
            } else {
                for (let r = 0; r < configDevices.length; r++) {
                    if (!configDevices[r].ip) {
                        continue;
                    }
                    await this.createBasicStates(configDevices[r].name, configDevices[r].ip, configDevices[r].room);
                }
            }
        } catch (err) {
            this.log.error(`Could not sync config: ${err}`);
        }
    }

    /**
     * Creates the device channel and optionally adds it to a room.
     *
     * @param {string} name Display name
     * @param {string} ip Device IP
     * @param {string} [room] enum.rooms.… or empty
     */
    async createBasicStates(name, ip, room) {
        this.log.debug(`Create basic states for Wiffi with ip ${ip}`);

        if (room) {
            try {
                await this.addChannelToEnumAsync('room', room, 'root', ipToId(ip));
            } catch (err) {
                this.log.error(`Could not add Wiffi with ${name} (${ip}) to enum. Error: ${err}`);
            }
        }

        try {
            // Create only if the channel is missing so existing live objects stay unchanged.
            await this.setObjectNotExistsAsync(`root.${ipToId(ip)}`, {
                type: 'channel',
                common: {
                    name: name,
                },
                native: {},
            });
        } catch (err) {
            this.log.error(`Could not create channel: ${err}`);
        }
    }

    /**
     * Builds the common object for a state from a Wiffi datapoint.
     *
     * @param {string} ip Device IP
     * @param {Record<string, any>} cstate Raw datapoint
     * @returns {Record<string, any> | null} common, or null if unusable
     */
    buildStateCommon(ip, cstate) {
        const state = {
            read: true,
            write: false,
            desc: '',
            unit: '',
            role: 'state',
        };

        if (Object.prototype.hasOwnProperty.call(cstate, 'homematic_name') && cstate.homematic_name) {
            state.id = cleanid(cstate.homematic_name);
        } else if (Object.prototype.hasOwnProperty.call(cstate, 'name') && cstate.name) {
            state.id = cleanid(cstate.name);
        } else {
            if (!cstate.desc) {
                cstate.desc = 'description missing';
            }
            this.log.warn(
                `Wiffi with ip ${ip} received a datapoint without homematic_name (description is ${cstate.desc})!`,
            );
            return null;
        }

        if (Object.prototype.hasOwnProperty.call(cstate, 'name') && cstate.name) {
            state.name = cstate.name.toString();
        }
        if (Object.prototype.hasOwnProperty.call(cstate, 'desc') && cstate.desc) {
            state.desc = cstate.desc;
        }
        if (Object.prototype.hasOwnProperty.call(cstate, 'unit') && cstate.unit) {
            state.unit = cstate.unit.replace(/grad/gi, '°');
        }

        if (Object.prototype.hasOwnProperty.call(cstate, 'type') && cstate.type) {
            switch (cstate.type) {
                case 'string':
                    state.type = 'string';
                    state.role = 'text';
                    break;
                case 'number':
                    state.type = 'number';
                    if (!state.write && state.read) {
                        state.role = 'value';
                    } else if (state.write && state.read) {
                        state.role = 'level';
                    }
                    break;
                case 'boolean':
                    state.type = 'boolean';
                    state.def = false;
                    if (state.write && state.read) {
                        state.role = 'switch';
                    } else if (state.read && !state.write) {
                        state.role = 'sensor';
                    } else if (!state.read && !state.write) {
                        state.role = 'button';
                    }
                    break;
                default:
            }
        }

        for (let j = 0; j < stateExtensions.length; j++) {
            if (
                state.id.search(RegExp(stateExtensions[j].expression, 'i')) !== -1 &&
                Object.prototype.hasOwnProperty.call(stateExtensions[j], 'extensions')
            ) {
                Object.assign(state, stateExtensions[j].extensions);
                break;
            }
        }

        return state;
    }

    /**
     * Creates missing states from the datagram (existing ones stay unchanged).
     *
     * @param {string} ip Device IP
     * @param {Record<string, any>} jsonContent Received JSON
     */
    async syncStates(ip, jsonContent) {
        this.log.debug(`Creating states for wiffi with ip ${ip}, if necessary.`);

        const states = await this.getStatesAsync(`${this.adapterDbPrefix}${ipToId(ip)}.*`);
        const statesInDb = [];
        const sysStatesInDb = [];

        for (const cstate in states) {
            if (!Object.prototype.hasOwnProperty.call(states, cstate)) {
                continue;
            }
            if (cstate.split('.').length === 5) {
                statesInDb.push(cstate.split('.')[cstate.split('.').length - 1]);
            } else if (cstate.split('.').length === 6) {
                sysStatesInDb.push(cstate.split('.')[cstate.split('.').length - 1]);
            }
        }

        if (jsonContent.Systeminfo) {
            for (const csysstate in jsonContent.Systeminfo) {
                if (!Object.prototype.hasOwnProperty.call(jsonContent.Systeminfo, csysstate)) {
                    continue;
                }
                if (!sysStatesInDb.includes(cleanid(csysstate))) {
                    await this.addState(
                        ip,
                        {
                            homematic_name: csysstate,
                            type: typeof jsonContent.Systeminfo[csysstate],
                            name: csysstate,
                            value: jsonContent.Systeminfo[csysstate],
                        },
                        true,
                    );
                }
            }
        }

        if (Array.isArray(jsonContent.vars)) {
            for (let i = 0; i < jsonContent.vars.length; i++) {
                const cstate = jsonContent.vars[i];
                if (!(
                    statesInDb.includes(cleanid(cstate.homematic_name)) || statesInDb.includes(cleanid(cstate.name))
                )) {
                    await this.addState(ip, cstate, false);
                }
            }
        }
    }

    /**
     * Creates a single state (normal or under Systeminfo).
     *
     * @param {string} ip Device IP
     * @param {Record<string, any>} cstate Raw datapoint
     * @param {boolean} isSysinfo true = Systeminfo folder
     */
    async addState(ip, cstate, isSysinfo) {
        const state = this.buildStateCommon(ip, cstate);
        if (!state) {
            return;
        }

        try {
            if (isSysinfo) {
                await this.setObjectNotExistsAsync(`root.${ipToId(ip)}.Systeminfo`, {
                    type: 'folder',
                    common: {
                        name: 'Systeminfo',
                    },
                    native: {},
                });
                const id = `root.${ipToId(ip)}.Systeminfo.${cleanid(state.id)}`;
                await this.setObjectNotExistsAsync(id, {
                    type: 'state',
                    common: state,
                    native: {},
                });
                this.log.debug(`Created state ${this.namespace}.${id} for wiffi ip ${ip}`);
                this.checkAndSubscribe(ip, state);
            } else {
                const id = `root.${ipToId(ip)}.${cleanid(state.id)}`;
                await this.setObjectNotExistsAsync(id, {
                    type: 'state',
                    common: state,
                    native: {},
                });
                this.log.debug(`Created state ${this.namespace}.${id} for wiffi ip ${ip}`);
                this.checkAndSubscribe(ip, state);
            }
        } catch (err) {
            this.log.error(`Could not create a state ${err}`);
        }
    }

    /**
     * Writes the current JSON values into the states (ack=true).
     *
     * @param {string} ip Device IP
     * @param {Record<string, any>} jsonContents Received JSON
     */
    async updateStates(ip, jsonContents) {
        if (Object.prototype.hasOwnProperty.call(jsonContents, 'Systeminfo')) {
            for (const citem in jsonContents.Systeminfo) {
                if (!Object.prototype.hasOwnProperty.call(jsonContents.Systeminfo, citem)) {
                    continue;
                }
                try {
                    await this.setStateAsync(`root.${ipToId(ip)}.Systeminfo.${cleanid(citem)}`, {
                        val: jsonContents.Systeminfo[citem],
                        ack: true,
                    });
                } catch (err) {
                    this.log.error(`Could not set state: ${err}`);
                }
            }
        }

        if (!Array.isArray(jsonContents.vars)) {
            return;
        }

        for (let i = 0; i < jsonContents.vars.length; i++) {
            const cstate = jsonContents.vars[i];

            if (!(Object.prototype.hasOwnProperty.call(cstate, 'homematic_name') && cstate.homematic_name)) {
                if (Object.prototype.hasOwnProperty.call(cstate, 'name') && cstate.name) {
                    cstate.homematic_name = cstate.name;
                } else {
                    if (!cstate.desc) {
                        cstate.desc = 'description missing';
                    }
                    this.log.debug(
                        `Wiffi with ip ${ip} received a datapoint without homematic_name (description is ${cstate.desc})!`,
                    );
                    continue;
                }
            }

            const val = castWiffiValue(cstate.value, cstate.type);
            try {
                await this.setStateAsync(`root.${ipToId(ip)}.${cleanid(cstate.homematic_name)}`, {
                    val: val,
                    ack: true,
                });
            } catch (err) {
                this.log.error(`Could not set state: ${err}`);
            }
        }
    }

    /**
     * Remembers writable states and subscribes to them.
     *
     * @param {string} ip Device IP
     * @param {Record<string, any>} state common of the state
     */
    checkAndSubscribe(ip, state) {
        if (Object.prototype.hasOwnProperty.call(state, 'write') && state.write) {
            const stateId = `${this.adapterDbPrefix}${ipToId(ip)}.${cleanid(state.id)}`;
            this.subscribeStates(`root.${ipToId(ip)}.${cleanid(state.id)}`);
            if (!this.subscribedStates.includes(stateId)) {
                this.subscribedStates.push(stateId);
            }
        }
    }

    /**
     * Switches an actuator via HTTP GET on the Wiffi (same as the old request() call).
     *
     * @param {string} ip Device IP
     * @param {string} actor Actuator name, e.g. buzzer
     * @param {unknown} value true = on, otherwise off
     */
    async switchActor(ip, actor, value) {
        const sendVal = value ? 'on' : 'off';
        const url = `http://${ip}/?${actor}:${sendVal}:`;

        try {
            const response = await fetch(url, {
                method: 'GET',
                headers: {
                    'Content-Type': 'application/json',
                },
                signal: AbortSignal.timeout(10000),
            });
            if (!response) {
                this.log.error(`Connection error on switching actor ${actor} to value ${sendVal}!`);
                return;
            }
            this.log.debug(`Successfully switched actor ${actor} to value ${sendVal}`);
        } catch (err) {
            this.log.error(`Connection error on switching actor ${actor} to value ${sendVal}! ${err}`);
        }
    }
}

if (require.main === module) {
    // Normal start of an instance
    new WiffiWz();
} else {
    // Compact mode: js-controller calls the factory
    module.exports = options => new WiffiWz(options);
}
