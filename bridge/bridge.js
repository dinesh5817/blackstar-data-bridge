const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const https = require("https");

/*
 * =========================================================
 * BLACKSTAR DATA BRIDGE
 * Starship Mission Data Collector
 * =========================================================
 *
 * SPACE X
 *    ↓
 * Fetch Starship JSON every second
 *    ↓
 * Extract current vehicle observation
 *    ↓
 * Determine whether the mission is LIVE
 *    ↓
 * If LIVE, check whether MET changed
 *    ↓
 * Stage only NEW live-MET observations in memory
 *    ↓
 * Publication controller
 *    ↓
 * GitHub REST API
 *    ↓
 * GitHub Pages
 *    ↓
 * Blackstar
 *
 * Collection and publication are deliberately separate.
 *
 * Collection:
 *   - runs every second
 *   - never waits for GitHub
 *   - only stages observations while a flight is LIVE
 *   - only stages when mission_time (MET) changes
 *
 * Publication:
 *   - has no fixed interval
 *   - publishes when pending data exists
 *   - verifies the public GitHub Pages JSON
 *   - only then confirms the publication locally
 *
 * =========================================================
 */


/* =========================================================
 * CONFIGURATION
 * ========================================================= */

const STARSHIP_DATA_URL =
    "https://sxcontent9668.blob.core.usgovcloudapi.net/" +
    "cms-assets/starship_tracker_public.json";

const GH_OWNER = "dinesh5817";
const GH_REPO = "blackstar-data-bridge";
const GH_BRANCH = "main";
const GH_FILE_PATH = "data/mission_data.json";

const GH_REPO_URL =
    "https://github.com/dinesh5817/blackstar-data-bridge";

const GH_PUBLIC_URL =
    "https://dinesh5817.github.io/blackstar-data-bridge/data/mission_data.json";

const GITHUB_API_BASE =
    "https://api.github.com";

const GITHUB_FILE_API_URL =
    `${GITHUB_API_BASE}/repos/${GH_OWNER}/${GH_REPO}/contents/${GH_FILE_PATH}`;

const GH_TOKEN =
    process.env.GH_TOKEN;

const POLL_INTERVAL = 1000;
const PUBLIC_VERIFICATION_INTERVAL = 1000;

const MISSION_DATA_PATH =
    path.join(
        __dirname,
        "../data/mission_data.json"
    );

const BRIDGE_STATE_PATH =
    path.join(
        __dirname,
        "../data/bridge_state.json"
    );


/* =========================================================
 * RUNTIME STATE
 * ========================================================= */

/*
 * Pending MissionData.
 *
 * ONLY observations that have not yet been confirmed as part
 * of a successfully published JSON.
 *
 * Key:
 *
 *   vehicle_key|gh_launch_id|mission_time
 *
 * The mission_time component is intentional because the
 * collection rule is based on MET changing.
 */
const pendingMissionData =
    new Map();


/*
 * Runtime state for each currently observed vehicle.
 *
 * This state is private to the Bridge.
 *
 * lastMissionTime:
 *   Latest MET observed from the feed.
 *
 * lastStagedMissionTime:
 *   Latest MET that was actually accepted into
 *   pendingMissionData.
 *
 * ghLaunchId:
 *   Identity of the current Starship flight.
 */
const vehicleRuntimeState =
    new Map();


let publicationInProgress = false;

let lastSuccessfulPublicationHash = null;


/* =========================================================
 * BASIC UTILITIES
 * ========================================================= */

function sleep(ms) {
    return new Promise(
        resolve => setTimeout(resolve, ms)
    );
}


function sha256(text) {
    return crypto
        .createHash("sha256")
        .update(text, "utf8")
        .digest("hex");
}


/* =========================================================
 * LOCAL DATA FILES
 * ========================================================= */

function ensureDataFiles() {
    const dataDirectory =
        path.dirname(
            MISSION_DATA_PATH
        );

    if (!fs.existsSync(dataDirectory)) {
        fs.mkdirSync(
            dataDirectory,
            {
                recursive: true
            }
        );
    }


    if (!fs.existsSync(MISSION_DATA_PATH)) {
        fs.writeFileSync(
            MISSION_DATA_PATH,
            JSON.stringify(
                {
                    mission: "starship",
                    mission_data: []
                },
                null,
                2
            )
        );
    }


    if (!fs.existsSync(BRIDGE_STATE_PATH)) {
        fs.writeFileSync(
            BRIDGE_STATE_PATH,
            JSON.stringify(
                {
                    last_successful_publication_hash:
                        null,

                    last_successful_publication_at:
                        null
                },
                null,
                2
            )
        );
    }
}


function loadPublishedMissionData() {
    const raw =
        fs.readFileSync(
            MISSION_DATA_PATH,
            "utf8"
        );

    if (!raw.trim()) {
        return {
            mission: "starship",
            mission_data: []
        };
    }


    const parsed =
        JSON.parse(raw);


    if (!Array.isArray(parsed.mission_data)) {
        throw new Error(
            "data/mission_data.json does not contain a mission_data array."
        );
    }


    return parsed;
}


function loadBridgeState() {
    const raw =
        fs.readFileSync(
            BRIDGE_STATE_PATH,
            "utf8"
        );

    if (!raw.trim()) {
        return {
            last_successful_publication_hash:
                null,

            last_successful_publication_at:
                null
        };
    }


    return JSON.parse(raw);
}


function saveBridgeState(state) {
    fs.writeFileSync(
        BRIDGE_STATE_PATH,
        JSON.stringify(
            state,
            null,
            2
        )
    );
}


function savePublishedMissionData(data) {
    fs.writeFileSync(
        MISSION_DATA_PATH,
        JSON.stringify(
            data,
            null,
            2
        )
    );
}


/* =========================================================
 * HTTP
 * ========================================================= */

function httpRequest(
    url,
    options = {},
    body = null
) {
    return new Promise(
        (resolve, reject) => {

            const parsed =
                new URL(url);


            const requestOptions = {
                hostname:
                    parsed.hostname,

                port:
                    parsed.port || 443,

                path:
                    `${parsed.pathname}${parsed.search}`,

                method:
                    options.method || "GET",

                headers: {
                    "User-Agent":
                        "Blackstar-Data-Bridge",

                    "Accept":
                        "application/json",

                    ...(options.headers || {})
                }
            };


            const req =
                https.request(
                    requestOptions,
                    res => {

                        let responseBody =
                            "";


                        res.on(
                            "data",
                            chunk => {
                                responseBody +=
                                    chunk;
                            }
                        );


                        res.on(
                            "end",
                            () => {

                                resolve({
                                    statusCode:
                                        res.statusCode,

                                    headers:
                                        res.headers,

                                    body:
                                        responseBody
                                });

                            }
                        );

                    }
                );


            req.on(
                "error",
                reject
            );


            if (body !== null) {
                req.write(body);
            }


            req.end();

        }
    );
}


async function fetchJson(
    url,
    options = {}
) {
    const response =
        await httpRequest(
            url,
            options
        );


    if (
        response.statusCode < 200 ||
        response.statusCode >= 300
    ) {
        throw new Error(
            `HTTP ${response.statusCode} from ${url}`
        );
    }


    return JSON.parse(
        response.body
    );
}


/* =========================================================
 * SPACE X DATA
 * ========================================================= */

async function fetchStarshipFeed() {
    return fetchJson(
        STARSHIP_DATA_URL
    );
}


function extractVehicleData(
    payload
) {
    const metadata =
        payload.metadata || {};


    const sourceGenerationTime =
        metadata.generation_time ??
        null;


    const trajectoryVersion =
        metadata.trajectory_version ??
        null;


    const vehicles = [];


    for (
        const [
            vehicleKey,
            vehiclePayload
        ]
        of Object.entries(payload)
    ) {

        if (
            vehicleKey === "metadata"
        ) {
            continue;
        }


        if (
            !vehiclePayload ||
            typeof vehiclePayload !==
                "object"
        ) {
            continue;
        }


        /*
         * SpaceX exposes the currently
         * tracked state under "current".
         */
        const current =
            vehiclePayload.current;


        if (
            !current ||
            typeof current !==
                "object"
        ) {
            continue;
        }


        const gpsTime =
            current.gps_time ??
            null;


        const missionTime =
            current.mission_time ??
            null;


        const altitude =
            current.altitude ??
            null;


        const speed =
            current.speed ??
            null;


        const latitude =
            current.latitude ??
            null;


        const longitude =
            current.longitude ??
            null;


        const rEcef =
            current.r_ecef ||
            {};


        vehicles.push({
            vehicle_key:
                vehicleKey,

            source_generation_time:
                sourceGenerationTime,

            trajectory_version:
                trajectoryVersion,

            gps_time:
                gpsTime,

            mission_time:
                missionTime,

            altitude:
                altitude,

            speed:
                speed,

            latitude:
                latitude,

            longitude:
                longitude,

            ecef_x:
                Array.isArray(rEcef)
                    ? (
                        rEcef[0] ??
                        null
                    )
                    : (
                        rEcef.x ??
                        null
                    ),

            ecef_y:
                Array.isArray(rEcef)
                    ? (
                        rEcef[1] ??
                        null
                    )
                    : (
                        rEcef.y ??
                        null
                    ),

            ecef_z:
                Array.isArray(rEcef)
                    ? (
                        rEcef[2] ??
                        null
                    )
                    : (
                        rEcef.z ??
                        null
                    ),

            trajectory:
                vehiclePayload.trajectory ??
                null,

            raw_vehicle_data:
                vehiclePayload
        });

    }


    return vehicles;
}


/* =========================================================
 * VEHICLE RUNTIME STATE
 * ========================================================= */

function getVehicleRuntimeState(
    vehicleKey
) {
    if (
        !vehicleRuntimeState.has(
            vehicleKey
        )
    ) {

        vehicleRuntimeState.set(
            vehicleKey,
            {
                lastMissionTime:
                    null,

                lastStagedMissionTime:
                    null,

                ghLaunchId:
                    null
            }
        );

    }


    return vehicleRuntimeState.get(
        vehicleKey
    );
}


/* =========================================================
 * LIVE MISSION DETECTION
 * ========================================================= */

/*
 * A mission is considered LIVE for collection purposes when
 * its MET is actively progressing, or when a new flight epoch
 * at MET 0 is observed.
 *
 * This deliberately does NOT use:
 *
 *     speed > 0
 *
 * because a spacecraft can be live while its speed is zero.
 *
 * The important signal for this Bridge is mission-time
 * progression.
 */
function isMissionLive(
    vehicle
) {
    const state =
        getVehicleRuntimeState(
            vehicle.vehicle_key
        );


    const missionTime =
        vehicle.mission_time;


    if (
        missionTime === null ||
        missionTime === undefined
    ) {
        return false;
    }


    const currentMET =
        Number(missionTime);


    if (
        !Number.isFinite(
            currentMET
        )
    ) {
        return false;
    }


    /*
     * MET 0 represents a new flight epoch.
     */
    if (
        currentMET === 0
    ) {
        return true;
    }


    /*
     * If MET is advancing compared with
     * the previous feed observation,
     * the mission is actively progressing.
     */
    if (
        state.lastMissionTime !== null &&
        currentMET >
            Number(
                state.lastMissionTime
            )
    ) {
        return true;
    }


    /*
     * Same MET:
     *
     * no new mission-time progress,
     * therefore nothing should be staged.
     */
    return false;
}


/* =========================================================
 * GH LAUNCH ID
 * ========================================================= */

function generateGhLaunchId(
    gpsTime
) {
    return `gh_starship_${gpsTime}`;
}


/*
 * Resolve the identity of the current flight.
 *
 * New flight:
 *
 *     previous MET > 0
 *             ↓
 *        current MET = 0
 *
 * When this occurs, a NEW gh_launch_id is created.
 *
 * If the Bridge starts in the middle of a currently
 * progressing flight, it can establish an identity when
 * it first observes MET advancing.
 */
function resolveGhLaunchId(
    vehicle
) {
    const state =
        getVehicleRuntimeState(
            vehicle.vehicle_key
        );


    const missionTime =
        vehicle.mission_time;


    if (
        missionTime === null ||
        missionTime === undefined
    ) {
        return null;
    }


    const currentMET =
        Number(missionTime);


    if (
        !Number.isFinite(
            currentMET
        )
    ) {
        return null;
    }


    const previousMET =
        state.lastMissionTime === null
            ? null
            : Number(
                state.lastMissionTime
            );


    /*
     * New flight epoch.
     */
    const isNewFlightEpoch =
        currentMET === 0 &&
        previousMET !== null &&
        previousMET > 0;


    if (
        isNewFlightEpoch
    ) {

        state.ghLaunchId =
            generateGhLaunchId(
                vehicle.gps_time
            );


        /*
         * MET 0 belongs to the new flight.
         */
        state.lastStagedMissionTime =
            null;

    }


    /*
     * Bridge startup directly on MET 0.
     */
    if (
        state.ghLaunchId === null &&
        currentMET === 0
    ) {

        state.ghLaunchId =
            generateGhLaunchId(
                vehicle.gps_time
            );

    }


    /*
     * Bridge startup in the middle of a
     * currently progressing flight.
     *
     * If MET advances and no flight identity
     * exists yet, establish one from this
     * first confirmed live observation.
     */
    if (
        state.ghLaunchId === null &&
        previousMET !== null &&
        currentMET > previousMET
    ) {

        state.ghLaunchId =
            generateGhLaunchId(
                vehicle.gps_time
            );

    }


    return state.ghLaunchId;
}


/* =========================================================
 * MISSION DATA IDENTITY
 * ========================================================= */

function missionDataKey(
    data
) {
    return [
        data.vehicle_key,
        data.gh_launch_id,
        data.mission_time
    ].join("|");
}


function addPendingMissionData(
    data
) {
    const key =
        missionDataKey(
            data
        );


    if (
        !pendingMissionData.has(
            key
        )
    ) {

        pendingMissionData.set(
            key,
            data
        );


        return true;

    }


    return false;
}


/* =========================================================
 * PUBLIC JSON SERIALIZATION
 * ========================================================= */

function serializeMissionData(
    data
) {
    return JSON.stringify(
        data,
        null,
        2
    );
}


function buildPublicationSnapshot() {
    const published =
        loadPublishedMissionData();


    const pending =
        [
            ...pendingMissionData.values()
        ];


    return {
        mission:
            "starship",

        mission_data: [
            ...published.mission_data,
            ...pending
        ]
    };
}


/* =========================================================
 * GITHUB API
 * ========================================================= */

function githubHeaders() {
    if (!GH_TOKEN) {
        throw new Error(
            "GH_TOKEN is not loaded into the environment."
        );
    }


    return {
        "Authorization":
            `Bearer ${GH_TOKEN}`,

        "Accept":
            "application/vnd.github+json",

        "X-GitHub-Api-Version":
            "2022-11-28",

        "Content-Type":
            "application/json"
    };
}


async function getGitHubFile() {
    return fetchJson(
        `${GITHUB_FILE_API_URL}?ref=${encodeURIComponent(GH_BRANCH)}`,
        {
            headers:
                githubHeaders()
        }
    );
}


async function publishToGitHub(
    content,
    currentFileSha
) {
    const body =
        JSON.stringify({
            message:
                "Update Starship mission telemetry",

            content:
                Buffer
                    .from(
                        content,
                        "utf8"
                    )
                    .toString("base64"),

            branch:
                GH_BRANCH,

            sha:
                currentFileSha
        });


    const response =
        await httpRequest(
            GITHUB_FILE_API_URL,
            {
                method:
                    "PUT",

                headers:
                    githubHeaders()
            },
            body
        );


    if (
        response.statusCode < 200 ||
        response.statusCode >= 300
    ) {
        throw new Error(
            `GitHub PUT failed: HTTP ${response.statusCode}\n` +
            response.body
        );
    }


    return JSON.parse(
        response.body
    );
}


/* =========================================================
 * PUBLIC GITHUB PAGES VERIFICATION
 * ========================================================= */

async function fetchPublicMissionData() {
    const response =
        await httpRequest(
            GH_PUBLIC_URL,
            {
                method:
                    "GET",

                headers: {
                    "User-Agent":
                        "Blackstar-Data-Bridge",

                    "Accept":
                        "application/json"
                }
            }
        );


    if (
        response.statusCode < 200 ||
        response.statusCode >= 300
    ) {
        throw new Error(
            `GitHub Pages returned HTTP ${response.statusCode}`
        );
    }


    return response.body;
}


async function waitForPublicConfirmation(
    expectedContentHash
) {
    while (true) {

        try {

            const publicContent =
                await fetchPublicMissionData();


            const publicHash =
                sha256(
                    publicContent
                );


            if (
                publicHash ===
                expectedContentHash
            ) {
                return true;
            }

        }
        catch (error) {

            console.error(
                "Public verification attempt failed:",
                error.message
            );

        }


        await sleep(
            PUBLIC_VERIFICATION_INTERVAL
        );

    }
}


/* =========================================================
 * PENDING DATA RECONCILIATION
 * ========================================================= */

function removeConfirmedPendingData(
    pendingSnapshot
) {
    for (
        const [key]
        of pendingSnapshot
    ) {

        /*
         * Only delete the exact observations
         * that were included in the confirmed
         * publication.
         *
         * Anything that arrived after the
         * publication snapshot remains pending.
         */
        pendingMissionData.delete(
            key
        );

    }
}


/* =========================================================
 * PUBLICATION
 * ========================================================= */

async function publishPendingData() {

    if (
        publicationInProgress
    ) {
        return;
    }


    if (
        pendingMissionData.size === 0
    ) {
        return;
    }


    publicationInProgress =
        true;


    try {

        /*
         * Freeze exactly what belongs
         * to this publication.
         */
        const pendingSnapshot =
            new Map(
                pendingMissionData
            );


        const publicationSnapshot =
            buildPublicationSnapshot();


        const publicationContent =
            serializeMissionData(
                publicationSnapshot
            );


        const publicationHash =
            sha256(
                publicationContent
            );


        console.log(
            `Preparing publication: ` +
            `${pendingSnapshot.size} new observations`
        );


        /*
         * Get the current GitHub file SHA.
         */
        const githubFile =
            await getGitHubFile();


        const currentFileSha =
            githubFile.sha;


        /*
         * Publish the complete JSON.
         */
        await publishToGitHub(
            publicationContent,
            currentFileSha
        );


        console.log(
            "GitHub accepted publication."
        );


        /*
         * Verify that GitHub Pages is serving
         * exactly the content we published.
         */
        console.log(
            "Waiting for GitHub Pages propagation..."
        );


        await waitForPublicConfirmation(
            publicationHash
        );


        console.log(
            "Public JSON confirmed."
        );


        /*
         * Commit the confirmed publication
         * to local mission_data.json.
         */
        savePublishedMissionData(
            publicationSnapshot
        );


        const state =
            loadBridgeState();


        state.last_successful_publication_hash =
            publicationHash;


        state.last_successful_publication_at =
            new Date().toISOString();


        saveBridgeState(
            state
        );


        lastSuccessfulPublicationHash =
            publicationHash;


        /*
         * Remove only the exact frozen
         * pending batch.
         */
        removeConfirmedPendingData(
            pendingSnapshot
        );


        console.log(
            `Publication confirmed. ` +
            `${pendingSnapshot.size} observations committed.`
        );

    }
    catch (error) {

        /*
         * Pending data is NOT cleared
         * when publication fails.
         */
        console.error(
            "Publication failed:",
            error.message
        );

    }
    finally {

        publicationInProgress =
            false;

    }
}


/* =========================================================
 * COLLECTION
 * ========================================================= */

async function collectOnce() {

    try {

        /*
         * Fetch SpaceX every second.
         */
        const payload =
            await fetchStarshipFeed();


        /*
         * Extract the currently tracked
         * vehicle observations.
         */
        const vehicles =
            extractVehicleData(
                payload
            );


        if (
            vehicles.length === 0
        ) {

            console.warn(
                "Starship feed returned no current vehicle data."
            );

            return;
        }


        let stagedCount = 0;


        for (
            const vehicle
            of vehicles
        ) {

            const state =
                getVehicleRuntimeState(
                    vehicle.vehicle_key
                );


            /*
             * Determine LIVE state before
             * updating runtime state.
             */
            const missionLive =
                isMissionLive(
                    vehicle
                );


            /*
             * Resolve flight identity.
             *
             * This can create a new gh_launch_id
             * when a new flight epoch is detected.
             */
            const ghLaunchId =
                resolveGhLaunchId(
                    vehicle
                );


            /*
             * Remember the latest MET seen.
             *
             * This is private Bridge runtime
             * state only.
             */
            state.lastMissionTime =
                vehicle.mission_time;


            /*
             * -------------------------------------------------
             * GATE 1: MISSION MUST BE LIVE
             * -------------------------------------------------
             */
            if (!missionLive) {
                continue;
            }


            /*
             * -------------------------------------------------
             * GATE 2: FLIGHT IDENTITY MUST EXIST
             * -------------------------------------------------
             */
            if (
                ghLaunchId === null
            ) {
                continue;
            }


            const currentMET =
                vehicle.mission_time;


            /*
             * -------------------------------------------------
             * GATE 3: MET MUST EXIST
             * -------------------------------------------------
             */
            if (
                currentMET === null ||
                currentMET === undefined
            ) {
                continue;
            }


            /*
             * -------------------------------------------------
             * GATE 4: MET MUST HAVE CHANGED
             * -------------------------------------------------
             *
             * Repeated feed responses with the same
             * MET are ignored.
             */
            if (
                state.lastStagedMissionTime !== null &&
                Number(currentMET) ===
                    Number(
                        state.lastStagedMissionTime
                    )
            ) {
                continue;
            }


            /*
             * Build the MissionData observation.
             */
            const missionData = {

                mission:
                    "starship",

                gh_launch_id:
                    ghLaunchId,

                vehicle_key:
                    vehicle.vehicle_key,

                source_generation_time:
                    vehicle.source_generation_time,

                trajectory_version:
                    vehicle.trajectory_version,

                gps_time:
                    vehicle.gps_time,

                mission_time:
                    currentMET,

                altitude:
                    vehicle.altitude,

                speed:
                    vehicle.speed,

                latitude:
                    vehicle.latitude,

                longitude:
                    vehicle.longitude,

                ecef_x:
                    vehicle.ecef_x,

                ecef_y:
                    vehicle.ecef_y,

                ecef_z:
                    vehicle.ecef_z,

                trajectory:
                    vehicle.trajectory,

                raw_vehicle_data:
                    vehicle.raw_vehicle_data
            };


            /*
             * Add only genuinely new
             * live-MET data to the pending
             * dictionary.
             */
            const added =
                addPendingMissionData(
                    missionData
                );


            if (
                added
            ) {

                state.lastStagedMissionTime =
                    currentMET;


                stagedCount++;

            }

        }


        /*
         * The log now distinguishes:
         *
         * feed collection
         * from
         * actual staging.
         */
        if (
            stagedCount > 0
        ) {

            console.log(
                `Staged ${stagedCount} ` +
                `live MET observation(s). ` +
                `Pending: ${pendingMissionData.size}`
            );

        }
        else {

            console.log(
                "Feed checked. " +
                "No new live-MET observation to stage."
            );

        }

    }
    catch (error) {

        console.error(
            "Collection failed:",
            error.message
        );

    }
}


/* =========================================================
 * STARTUP
 * ========================================================= */

async function startup() {

    ensureDataFiles();


    const state =
        loadBridgeState();


    lastSuccessfulPublicationHash =
        state.last_successful_publication_hash;


    if (!GH_TOKEN) {

        throw new Error(
            "GH_TOKEN is missing. " +
            "Load it from .env before starting the bridge."
        );

    }


    console.log("");


    console.log(
        "=============================================="
    );


    console.log(
        "BLACKSTAR DATA BRIDGE"
    );


    console.log(
        "Starship Mission Data Collector"
    );


    console.log(
        "=============================================="
    );


    console.log("");


    console.log(
        `Source: ${STARSHIP_DATA_URL}`
    );


    console.log(
        `Repository: ${GH_REPO_URL}`
    );


    console.log(
        `Public JSON: ${GH_PUBLIC_URL}`
    );


    console.log("");


    console.log(
        "Collection interval: 1 second"
    );


    console.log(
        "Staging rule: LIVE + changed MET"
    );


    console.log(
        "Publication interval: event-driven"
    );


    console.log("");


    /*
     * Initial collection.
     */
    await collectOnce();


    /*
     * Continuous SpaceX collection.
     */
    setInterval(
        collectOnce,
        POLL_INTERVAL
    );


    /*
     * Publication controller.
     *
     * This checks for pending work every second,
     * but it does NOT mean the JSON is published
     * every second.
     *
     * No pending data:
     *     no publication.
     *
     * Pending data:
     *     attempt publication.
     */
    setInterval(
        publishPendingData,
        1000
    );
}


/* =========================================================
 * START
 * ========================================================= */

startup().catch(
    error => {

        console.error("");


        console.error(
            "BLACKSTAR DATA BRIDGE FAILED TO START"
        );


        console.error(
            error.message
        );


        console.error("");


        process.exit(1);

    }
);