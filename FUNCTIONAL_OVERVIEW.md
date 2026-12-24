# Campus IoT Platform — Functional Overview

## A. General presentation

Campus IoT Platform is a browser-based application for connecting LoRaWAN devices to a building management system (BMS). It receives decoded device measurements through an MQTT broker, writes mapped values to BACnet objects, reads configured control values from the BMS, and can send resulting commands back to devices through LoRaWAN downlinks.

The application also manages building zones and schedules. It can turn events from iCalendar feeds into BACnet schedules, or add calendar events to schedules that already exist on a controller.

The application runs as a Node.js web server (Node.js 20 or later) and serves its own browser interface. The supplied Docker setup uses Node.js 22, exposes port 3000 by default, restarts the container unless stopped, and keeps application data in a persistent volume. MQTT, BMS and calendar services are used only when their relevant settings and features are configured.

## B. Functional overview

- **MQTT connection:** Connects to a configured LoRaWAN network-server broker, subscribes to an uplink topic, reports connection status and retries after a connection closes.
- **LoRaWAN-to-BACnet mapping:** Identifies a device and profile from each supported network-server message, maps decoded payload fields to BACnet value objects, and checks the configured instance allocation.
- **BMS connections and tools:** Stores named controller connections; tests them; discovers BACnet devices; lists supported values and schedules; and can delete selected controller objects.
- **Downlink control:** Compares mapped device or BMS values according to each object’s configured policy, selects a LoRaWAN port and publishes a network-server-specific downlink when a policy is met.
- **Class C polling:** For devices already seen through MQTT, periodically rereads eligible downlink values from the BMS and sends a downlink when the configured change policy requires it.
- **Zones and schedules:** Retrieves iCalendar events, applies zone rules and updates BACnet schedules. For REST-connected controllers, it also maintains schedule-output analog values and bindings to device objects.
- **Configuration management:** Edits, validates, saves, imports and exports device profiles, BMS connections, MQTT settings and zone/schedule settings. The device profile section organizes settings into LoRaWAN, LoRaWAN to BACnet, BACnet and Overview tabs. AV and BV allocation settings and availability tables are grouped under collapsed Analog values and Binary values sections. Overview summarizes the device class, fleet size, BMS connection and directional payload mappings, including each BACnet object's AV or BV type and automatic instance offset or manual instance number.
- **Authentication and diagnostics:** Optionally protects the interface and APIs with a password; shows MQTT status, received messages and application logs. Device-profile debug controls are available under the collapsed Debug options section in Overview.
- **Payload-name catalogue:** Learns decoded payload field names from supported uplinks in memory and makes the accumulated names available to the configuration editor.

## C. Sequential functional flow

```text
APPLICATION START
|
+--> Load environment settings and start the HTTP server
|
+--> Start background initialization (independent branches)
|    |
|    +--> Read saved MQTT settings
|    |    |
|    |    +--> Auto-connect enabled? -- yes --> Connect to broker and subscribe
|    |    |                                      |
|    |    |                                      +--> On close/error: report status;
|    |    |                                           MQTT client retries connection
|    |    +--> no --> Wait for a user connection request
|    |
|    +--> Read device profiles and enable Class C polling if any profile uses it
|    |
|    +--> Read zone/schedule settings, validate and start active schedule groups
|
+--> Serve browser interface and API requests
     |
     +--> Check optional password protection
     |    +--> Enabled and session invalid/expired --> show login
     |    +--> Disabled or authenticated --> load configuration and settings
     |
     +--> Browser refreshes MQTT status, logs and raw-message history every ~1.2 s
     +--> Browser refreshes the payload-name catalogue every ~5 s
     |
     +--> Wait for a user action or external MQTT message
          |
          +--> User saves/imports configuration
          |    |
          |    +--> Validate device profiles and, if supplied, zones/schedules
          |    +--> Invalid --> return validation errors; do not save
          |    +--> Valid --> persist JSON settings
          |    +--> Update device-profile state and Class C polling
          |    +--> If schedules were included: replace the active schedule loops
          |
          +--> User connects to MQTT
          |    |
          |    +--> Save submitted settings, validate broker/topic and connect
          |    +--> Subscribe to the selected uplink topic
          |
          +--> MQTT message received
          |    |
          |    +--> Add message to raw history
          |    +--> Is it a message on a recognized downlink topic? -- yes --> ignore for processing
          |    +--> Learn payload field names when the message has a supported uplink shape
          |    +--> Identify network-server format and decoded device payload
          |    +--> Validate device name, profile, device number and server/profile match
          |    +--> Build mapped BACnet values and BACnet object identifiers
          |    +--> Serialize processing for this device
          |    +--> Write uplink values to BMS (create missing objects where supported)
          |    +--> Read mapped downlink values from BMS (create missing objects where supported)
          |    +--> Did BMS processing succeed and is there a downlink trigger?
          |           +--> no --> log result; wait for another event
          |           +--> yes --> choose priority and port, group port values,
          |                        format network-server message and publish through MQTT
          |
          +--> Class C timer (every 10 s, if enabled)
          |    |
          |    +--> Consider previously received devices only
          |    +--> Group eligible downlink objects by BMS controller
          |    +--> Read their current BMS values
          |    +--> Apply change policies and publish any required downlinks
          |
          +--> Schedule timer
               |
               +--> For each active zone, fetch calendar and process its events
               +--> Update the corresponding BACnet schedule
               +--> For REST-connected iCalendar groups, separately read schedule
                    present values and mirror them to schedule-output analog values
               +--> Wait the configured interval and repeat while this configuration
                    remains active
```

### Main decision points and timing

- MQTT subscription starts only after a connection is established. The client uses a 20-second reconnect period after a closed connection.
- Uplink messages are ignored when they are recognized as downlink publications, notifications, or certain network-server control messages. Unknown formats, missing decoded payloads and profile mismatches are logged instead of being sent to the BMS.
- Device processing is serialized per device so concurrent messages for the same device do not update it simultaneously.
- A device is eligible for Class C polling only after an uplink has created runtime state for it. Polling occurs every 10 seconds, and only downlink objects using the two “on change” strategies participate.
- Schedule update loops run immediately and then serially at their configured interval. REST schedule-output updates wait one second before their first read and then use a separate configured interval.
- Saving a new schedule configuration invalidates the previous loops. A failed calendar update is logged for that zone; the remaining zones and later scheduled iterations can still run.

## D. Functional descriptions

### 1. Browser access and authentication

- **Objective:** Provide a protected configuration and monitoring interface.
- **Trigger:** Browser opens the application, submits a login, or a user changes password settings.
- **Steps:** The browser checks authentication status. If a password is configured, it requests a login; otherwise it opens the workspace. Successful authentication creates a session cookie valid for 12 hours. Authentication attempts are limited to 10 per IP during a 15-minute window.
- **Data and effects:** Optional password hash is stored with application data; API mutations are checked for same-origin requests. Health and authentication-status routes remain available before API authentication is applied.
- **Interactions:** An expired or invalid session causes the browser to return to the login screen.

### 2. Device profiles and LoRaWAN-to-BACnet mapping

- **Objective:** Define how each LoRaWAN device fleet is represented by BACnet analog-value and binary-value objects.
- **Trigger:** A decoded uplink arrives on the subscribed MQTT topic.
- **Steps:** The application recognizes supported payload formats for The Things Stack/TTN, ChirpStack, Actility or Requea; extracts the device name, device identifier and decoded fields; and expects a name consisting of a profile name followed by a hyphen and device number. For Requea, the device name comes from `uplink.description` and mapped fields come from `uplink.decoded`. It checks that the profile exists, the number is within the profile’s configured maximum, and the incoming network server matches the profile. Configured payload fields are mapped to BACnet objects, with automatic instance numbers calculated from the profile’s offsets, per-device ranges and device number.
- **Data and effects:** The mapped device snapshot contains its resolved identity, object names, values, controller and, where supported, downlink topic. Decoded field names are added to the in-memory catalogue for later selection in the editor. Requea suggestions use paths to scalar values, such as `data[0].valveTemperature`.
- **Interactions:** The resulting snapshot is processed by the selected BMS adapter, then may be passed to downlink evaluation.
- **Conditions:** Messages without a decoder, with missing mapped fields, with invalid device names or with a network-server mismatch are rejected from BMS processing. A profile with no object mappings is reported as a warning.

### 3. BMS connection management and object tools

- **Objective:** Configure and inspect the controllers used by profiles and zones.
- **Trigger:** A user creates/edits a connection, requests a connection test, uses BACnet Who-Is discovery, lists objects, or deletes selected objects.
- **Steps:** Connections use either native BACnet or the supported Distech Controls v2 REST API. Tests check controller reachability; native BACnet testing can also report if object creation/deletion services are unavailable. Who-Is sends BACnet broadcast discovery and attempts to read each discovered device name. Object listing retrieves supported analog values, binary values and schedules and their readable properties. Profile-specific inspection matches BMS objects against the selected device profile and its configured zones.
- **Data and effects:** Connection names, addresses, protocol and REST credentials are saved with the configuration. Object deletion is an explicit user action with confirmation; individual failures are returned to the interface.
- **Interactions:** A profile’s assigned connection determines where uplinks, downlink reads and schedule operations are sent. Zones using an iCalendar schedule must resolve to one common BMS connection for their devices.

### 4. BACnet uplink writes and downlink reads

- **Objective:** Exchange current sensor and control values with the selected BMS.
- **Trigger:** A valid mapped MQTT uplink reaches its BMS-processing step.
- **Steps:** The application writes all mapped uplink values, then reads configured downlink objects. If expected BACnet objects are missing, the adapters attempt to create and initialize them before continuing. For a newly created downlink object controlled by an iCalendar zone, its initial value is taken from the relevant schedule when readable; otherwise the previous runtime value or profile default is used.
- **Data and effects:** BACnet object present values are written or read. Failures are logged and prevent a successful processing outcome.
- **Interactions:** Successful processing is a prerequisite for MQTT downlink evaluation.

### 5. MQTT downlink generation and Class C polling

- **Objective:** Send control values back to LoRaWAN devices only when configured conditions call for them.
- **Trigger:** Normally, a successfully processed uplink; for Class C profiles, a 10-second polling timer after the device has been seen.
- **Steps:** Downlink objects are checked against their configured strategy: value changed, changed outside a configured range, or differs from a selected uplink object (with or without a range). Among triggered objects, high port priority takes precedence over low priority. Values for downlink objects sharing the selected port are grouped into one payload.
- **Data and effects:** The generated JSON is published to the device’s downlink topic. The Things Stack/TTN uses a push or replace topic and decoded payload structure; ChirpStack and Actility use their respective command/downlink structures. Requea MQTT downlinks are not currently supported. The application records values used for later change comparisons.
- **Conditions:** The MQTT client must be connected and the BMS operation must succeed. The confirmation flag is enabled for the two “on change of this value” strategies. ChirpStack queue flushing is explicitly not supported by the implemented path.

### 6. Zones, iCalendar events and BACnet schedules

- **Objective:** Apply calendar-driven occupied/unoccupied values to BACnet schedules and related device objects.
- **Trigger:** Application startup or a successful save of configuration containing zone/schedule settings.
- **Steps:** The application validates zones, resolves zone defaults and device bindings, excludes zones marked as excluded, and groups the rest by BMS connection and schedule mode.
  - **iCalendar-managed zones:** The controller’s configured schedule range is cleared and schedules for active zones are set up. REST-connected controllers also have schedule-output analog values and bindings prepared. Native BACnet controllers receive references from schedules to the assigned device analog values.
  - **Existing-schedule zones:** No schedule setup or binding creation is performed; calendar events are written to the specified existing schedule.
  - **Recurring updates:** Each active zone’s calendar is fetched. Events within the configured preview window are expanded, filtered by configured description exclusions, and then grouped by day or filtered by minimum duration. Time zone, offsets and occupied/unoccupied values are applied before writing schedule exceptions and weekly settings.
- **Data and effects:** Calendar data is read as iCalendar; resulting BACnet schedules carry event transitions. For REST-connected iCalendar groups, a separate loop reads schedule present values and writes them to the associated schedule-output analog values.
- **Interactions:** Schedule values can provide the initial value for a newly created downlink object. Zone/device bindings also determine which device numbers receive schedule control.
- **Conditions:** Invalid configuration prevents schedule startup. An iCalendar-managed zone needs devices, and its devices must use one BMS connection. An existing-schedule zone needs an explicit schedule identifier and an available schedule object on the controller.

### 7. Configuration, import/export and payload catalogue

- **Objective:** Let an operator manage all settings without editing the data files directly.
- **Trigger:** User edits a form, saves settings, opens the JSON editor, or imports/exports configuration.
- **Steps:** Device profiles and schedule settings are validated before saving. Imports accept supported JSON files individually or in a ZIP archive and are validated before replacing the browser’s working configuration. Export downloads device profiles, MQTT settings, zones/schedules and BMS connections together in a ZIP archive. MQTT connection settings can also be saved when the user requests a broker connection.
- **Data and effects:** Settings are persisted as JSON files in the application data directory. Configuration writes use temporary files before replacing the stored files. The payload-name catalogue is held in memory, updated as supported uplinks are received and returned to the editor. It is cleared on application restart; saving a modified profile clears only that profile's suggestions.
- **Interactions:** A successful save updates profile runtime state and Class C polling; if zones/schedules were included, it also replaces their active loops.

### 8. Logs and live status

- **Objective:** Let operators see broker state, received MQTT traffic and application processing results.
- **Trigger:** MQTT events and service operations create entries; the browser requests updates periodically.
- **Steps:** The server retains up to 300 application log entries and 300 raw MQTT messages in memory. The browser requests new entries after its latest sequence number; display can be suspended or cleared.
- **Data and effects:** Log entries include a timestamp, level and message; raw entries include topic and payload text. These histories are runtime-only and are not persisted across server restarts.
- **Interactions:** Device-specific diagnostic output depends on the debug categories configured for the profile; errors are logged regardless.

## E. Communications and data exchanges

| Communication | Role and exchanged information | Trigger |
|---|---|---|
| **Browser ↔ application REST API** | The browser sends and receives JSON for authentication, configuration, MQTT settings/status/logs, BMS tools, calendar tests and the payload catalogue. | Page initialization, periodic status refreshes and explicit user actions. |
| **MQTT broker ↔ application** | The application subscribes to the configured topic and receives network-server uplink JSON. It publishes JSON downlinks using the network server’s topic and payload format where supported. Supported uplink formats are The Things Stack/TTN, ChirpStack, Actility and Requea; Requea MQTT downlinks are not currently supported. | Broker connect/subscribe; incoming messages; an eligible downlink decision. |
| **Native BACnet ↔ BMS** | BACnet communication uses UDP port 47808. The application reads/writes object present values and schedule properties, creates missing mapped objects when possible, discovers devices with Who-Is, and performs schedule setup/binding operations. | Connection tests, object tools, mapped MQTT uplinks, Class C polling or schedule startup/update. |
| **Distech Controls REST API ↔ BMS** | HTTPS requests use the Distech Controls v2 API for object reads/writes, object creation/deletion, schedules, schedule-output analog values and bindings. The application uses configured Basic credentials. The current adapter accepts self-signed controller certificates. | The same functional events as native BACnet, when a connection uses the REST protocol. |
| **iCalendar source → application** | HTTP or HTTPS calendar content is retrieved and interpreted as VEVENT records, including recurring occurrences, descriptions, summaries, start/end times and exclusions. | Calendar test requests or recurring schedule updates. |
| **Local JSON storage** | Device profiles, controller assignments, MQTT settings, zones/schedules and optional password hash are read or written locally. | Startup, configuration changes or authentication changes. |

“BACnet” and “Distech REST API” are separate BMS connection modes; the REST API is not the LoRaWAN network-server connection. MQTT is used for device uplinks and downlinks, while BACnet/REST handles controller objects and schedules.

## F. Operating scenarios

### Normal startup

1. The HTTP server starts and serves the browser interface.
2. Saved MQTT settings are read; the broker is contacted only if auto-connect is enabled.
3. Device profiles are read and Class C polling is enabled if applicable.
4. Saved zone/schedule settings are validated and active schedule work is started.
5. On opening the interface, authentication is checked; after access is granted, settings are loaded, saved BMS connections are tested, and MQTT status/log panels begin refreshing.

### Valid LoRaWAN uplink

1. The broker delivers a message on the subscribed topic.
2. The message is added to raw history; recognized downlink-topic messages are not reprocessed as uplinks.
3. The application identifies the network-server format, device/profile and decoded values.
4. It maps payload fields to BACnet objects and resolves automatic instance numbers.
5. It writes uplink objects and reads downlink objects from the BMS.
6. If BMS processing succeeds and a downlink policy is triggered, it publishes grouped values on the selected port. Otherwise it waits for another message.

### Class C control update

1. The 10-second timer runs while at least one profile is configured as Class C.
2. Only devices already present in runtime state are considered.
3. Eligible BMS values are read by controller group; triggered values are published through MQTT.
4. Errors are logged, and a later timer iteration can try again.

### Calendar and schedule update

1. Startup or a schedule-containing configuration save starts a new schedule generation and invalidates earlier loops.
2. Invalid settings are logged and prevent the new schedule service from starting.
3. Valid iCalendar-managed groups prepare their schedules and bindings; existing-schedule groups skip this setup.
4. Calendar events are fetched and each zone is updated. A failure for one zone is logged without preventing later zones from being attempted.
5. The update repeats at the configured interval. REST iCalendar groups separately mirror schedule values to schedule-output analog values.

### MQTT connection loss and recovery

1. The broker connection closes or emits an error; the application updates status and logs the event.
2. The MQTT client attempts reconnection using its configured 20-second reconnect period.
3. After connection returns, it subscribes to the configured uplink topic again.
4. If the operator disconnects explicitly, the client is closed and automatic reconnection is stopped.

### Processing or external-service error

1. Invalid MQTT JSON, unsupported payloads, profile mismatches, missing values or BMS errors are logged; the affected message does not proceed as a successful BMS operation.
2. A failed calendar fetch/update is logged for that zone; later zones or later polling iterations continue.
3. REST/BACnet connection tests and BMS object operations return their error to the interface.
4. The project implements specific missing-object creation/re-read paths and schedule recreation for eligible iCalendar-managed zones. It does not show a general retry loop for arbitrary BMS failures.

## G. Summary

The application stores operator-defined device, controller, MQTT and schedule settings; receives decoded LoRaWAN uplinks over MQTT; maps and exchanges values with BACnet controllers; and publishes downlinks when configured conditions are met. In parallel, configured zones periodically turn calendar events into BACnet schedule updates. The browser provides configuration, diagnostics and optional password protection, while MQTT reconnection and scheduled refresh loops handle the recurring background work.

### Confirmed limits and areas not implemented

- ChirpStack-specific gRPC fields are present in the settings interface and stored configuration, but the inspected application runtime uses MQTT for ChirpStack messages and does not perform gRPC operations.
- MQTT queue flushing is not implemented for ChirpStack; the application logs that limitation when requested.
- Class C polling depends on a device having first been received through MQTT; it is not an independent discovery of all configured devices.
- BMS schedule updates are request/response operations; the application does not maintain a separate persistent BMS connection or show a universal BMS reconnection service.
- The application package in `Application/` is the documented scope. Adjacent Node-RED assets are outside that application scope and are not described here.
