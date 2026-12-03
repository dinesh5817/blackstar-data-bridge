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
 * Extract MissionData
 *    ↓
 * Temporary pending dictionary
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
 *   - stores unpublished observations in memory
 *
 * Publication:
 *   - has no fixed interval
 *   - publishes when pending data exists
 *   - verifies the public GitHub Pages JSON
 *   - only then confirms the publication locally
 * =========================================================
 */


// =========================================================
// CONFIGURATION
// =========================================================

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

const GITHUB_API_BASE = "https://api.github.com";

const GITHUB_FILE_API_URL =
    `${GITHUB_API_BASE}/repos/${GH_OWNER}/${GH_REPO}/contents/${GH_FILE_PATH}`;

const GH_TOKEN = process.env.GH_TOKEN;

const POLL_INTERVAL = 1000;
const PUBLIC_VERIFICATION_INTERVAL = 1000;

const MISSION_DATA_PATH =
    path.join(__dirname, "../data/mission_data.json");

const BRIDGE_STATE_PATH =
    path.join(__dirname, "../data/bridge_state.json");


// =========================================================
// RUNTIME STATE
// =========================================================

/*
 * Pending MissionData.
 *
 * This contains ONLY observations that have not yet been
 * confirmed as part of a successfully published JSON.
 *
 * Key:
 *   vehicle_key|gps_time|source_generation_time
 *
 * Value:
 *   MissionData object
 */
const pendingMissionData = new Map();

let publicationInProgress = false;

let lastSuccessfulPublicationHash = null;

let currentGhLaunchId = null;
let lastMissionTime = null;


// =========================================================
// BASIC UTILITIES
// =========================================================

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}


function sha256(text) {
    return crypto
        .createHash("sha256")
        .update(text, "utf8")
        .digest("hex");
}


function ensureDataFiles() {
    const dataDirectory = path.dirname(MISSION_DATA_PATH);

    if (!fs.existsSync(dataDirectory)) {
        fs.mkdirSync(dataDirectory, { recursive: true });
    }

    if (!fs.existsSync(MISSION_DATA_PATH)) {
        fs.writeFileSync(
            MISSION_DATA_PATH,
            JSON.stringify({
                mission: "starship",
                mission_data: []
            }, null, 2)
        );
    }

    if (!fs.existsSync(BRIDGE_STATE_PATH)) {
        fs.writeFileSync(
            BRIDGE_STATE_PATH,
            JSON.stringify({
                last_successful_publication_hash: null,
                last_successful_publication_at: null
            }, null, 2)
        );
    }
}


function loadPublishedMissionData() {
    const raw = fs.readFileSync(MISSION_DATA_PATH, "utf8");

    if (!raw.trim()) {
        return {
            mission: "starship",
            mission_data: []
        };
    }

    const parsed = JSON.parse(raw);

    if (!Array.isArray(parsed.mission_data)) {
        throw new Error(
            "data/mission_data.json does not contain a mission_data array."
        );
    }

    return parsed;
}


function loadBridgeState() {
    const raw = fs.readFileSync(BRIDGE_STATE_PATH, "utf8");

    if (!raw.trim()) {
        return {
            last_successful_publication_hash: null,
            last_successful_publication_at: null
        };
    }

    return JSON.parse(raw);
}


function saveBridgeState(state) {
    fs.writeFileSync(
        BRIDGE_STATE_PATH,
        JSON.stringify(state, null, 2)
    );
}


function savePublishedMissionData(data) {
    fs.writeFileSync(
        MISSION_DATA_PATH,
        JSON.stringify(data, null, 2)
    );
}


// =========================================================
// HTTP
// =========================================================

function httpRequest(url, options = {}, body = null) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);

        const requestOptions = {
            hostname: parsed.hostname,
            port: parsed.port || 443,
            path: `${parsed.pathname}${parsed.search}`,
            method: options.method || "GET",
            headers: {
                "User-Agent": "Blackstar-Data-Bridge",
                "Accept": "application/json",
                ...(options.headers || {})
            }
        };

        const req = https.request(requestOptions, res => {
            let responseBody = "";

            res.on("data", chunk => {
                responseBody += chunk;
            });

            res.on("end", () => {
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    body: responseBody
                });
            });
        });

        req.on("error", reject);

        if (body !== null) {
            req.write(body);
        }

        req.end();
    });
}


async function fetchJson(url, options = {}) {
    const response = await httpRequest(url, options);

    if (
        response.statusCode < 200 ||
        response.statusCode >= 300
    ) {
        throw new Error(
            `HTTP ${response.statusCode} from ${url}`
        );
    }

    return JSON.parse(response.body);
}


// =========================================================
// SPACE X DATA
// =========================================================

async function fetchStarshipFeed() {
    return fetchJson(STARSHIP_DATA_URL);
}


function extractVehicleData(payload) {
    const metadata = payload.metadata || {};

    const sourceGenerationTime =
        metadata.generation_time ?? null;

    const trajectoryVersion =
        metadata.trajectory_version ?? null;

    const vehicles = [];

    for (const [vehicleKey, vehiclePayload] of Object.entries(payload)) {

        if (vehicleKey === "metadata") {
            continue;
        }

        if (
            !vehiclePayload ||
            typeof vehiclePayload !== "object"
        ) {
            continue;
        }

        const gpsTime =
            vehiclePayload.gps_time ?? null;

        const missionTime =
            vehiclePayload.mission_time ?? null;

        const altitude =
            vehiclePayload.altitude ?? null;

        const speed =
            vehiclePayload.speed ?? null;

        const latitude =
            vehiclePayload.latitude ?? null;

        const longitude =
            vehiclePayload.longitude ?? null;

        const rEcef =
            vehiclePayload.r_ecef || {};

        vehicles.push({
            vehicle_key: vehicleKey,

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
                rEcef.x ?? null,

            ecef_y:
                rEcef.y ?? null,

            ecef_z:
                rEcef.z ?? null,

            trajectory:
                vehiclePayload.trajectory ?? null,

            raw_vehicle_data:
                vehiclePayload
        });
    }

    return vehicles;
}


// =========================================================
// GH LAUNCH ID
// =========================================================

function generateGhLaunchId(gpsTime) {
    return `gh_starship_${gpsTime}`;
}


function resolveGhLaunchId(vehicles) {

    /*
     * A new flight is identified by the transition:
     *
     * previous mission_time > 0
     *          ↓
     * current mission_time == 0
     *
     * The bridge sees this directly because it continuously
     * consumes the SpaceX feed.
     */

    const latestVehicle =
        [...vehicles]
            .sort(
                (a, b) =>
                    (b.source_generation_time || 0) -
                    (a.source_generation_time || 0)
            )[0];

    if (!latestVehicle) {
        return null;
    }

    const missionTime =
        latestVehicle.mission_time;

    const isEpoch =
        missionTime !== null &&
        missionTime !== undefined &&
        Number(missionTime) === 0;

    const hadPreviousMissionTime =
        lastMissionTime !== null &&
        Number(lastMissionTime) > 0;

    if (
        isEpoch &&
        hadPreviousMissionTime
    ) {
        currentGhLaunchId =
            generateGhLaunchId(
                latestVehicle.gps_time
            );
    }

    if (
        currentGhLaunchId === null &&
        isEpoch
    ) {
        /*
         * Handles the first observed flight epoch after
         * bridge startup.
         */
        currentGhLaunchId =
            generateGhLaunchId(
                latestVehicle.gps_time
            );
    }

    if (
        missionTime !== null &&
        missionTime !== undefined
    ) {
        lastMissionTime = missionTime;
    }

    return currentGhLaunchId;
}


// =========================================================
// MISSION DATA IDENTITY
// =========================================================

function missionDataKey(data) {
    return [
        data.vehicle_key,
        data.gps_time,
        data.source_generation_time
    ].join("|");
}


function addPendingMissionData(data) {
    const key = missionDataKey(data);

    if (!pendingMissionData.has(key)) {
        pendingMissionData.set(key, data);
    }
}


// =========================================================
// PUBLIC JSON SERIALIZATION
// =========================================================

function serializeMissionData(data) {
    return JSON.stringify(data, null, 2);
}


function buildPublicationSnapshot() {

    const published =
        loadPublishedMissionData();

    const pending =
        [...pendingMissionData.values()];

    return {
        mission: "starship",

        mission_data: [
            ...published.mission_data,
            ...pending
        ]
    };
}


// =========================================================
// GITHUB API
// =========================================================

function githubHeaders() {
    if (!GH_TOKEN) {
        throw new Error(
            "GH_TOKEN is not loaded into the environment."
        );
    }

    return {
        "Authorization": `Bearer ${GH_TOKEN}`,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json"
    };
}


async function getGitHubFile() {
    return fetchJson(
        `${GITHUB_FILE_API_URL}?ref=${encodeURIComponent(GH_BRANCH)}`,
        {
            headers: githubHeaders()
        }
    );
}


async function publishToGitHub(content, currentFileSha) {

    const body = JSON.stringify({
        message: "Update Starship mission telemetry",
        content: Buffer
            .from(content, "utf8")
            .toString("base64"),
        branch: GH_BRANCH,
        sha: currentFileSha
    });

    const response =
        await httpRequest(
            GITHUB_FILE_API_URL,
            {
                method: "PUT",
                headers: githubHeaders()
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

    return JSON.parse(response.body);
}


// =========================================================
// PUBLIC GITHUB PAGES VERIFICATION
// =========================================================

async function fetchPublicMissionData() {

    const response =
        await httpRequest(
            GH_PUBLIC_URL,
            {
                method: "GET",
                headers: {
                    "User-Agent": "Blackstar-Data-Bridge",
                    "Accept": "application/json"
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
                sha256(publicContent);

            if (publicHash === expectedContentHash) {
                return true;
            }

        } catch (error) {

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


// =========================================================
// PENDING DATA RECONCILIATION
// =========================================================

function removeConfirmedPendingData(
    pendingSnapshot
) {

    for (const [key] of pendingSnapshot) {

        /*
         * Only delete the exact observations that were part
         * of the publication that has now been verified.
         *
         * Anything that arrived after the snapshot remains
         * pending.
         */
        pendingMissionData.delete(key);
    }
}


// =========================================================
// PUBLICATION
// =========================================================

async function publishPendingData() {

    if (publicationInProgress) {
        return;
    }

    if (pendingMissionData.size === 0) {
        return;
    }

    publicationInProgress = true;

    try {

        /*
         * Freeze exactly what belongs to this publication.
         *
         * New telemetry arriving while GitHub Pages propagates
         * remains in pendingMissionData for the next publication.
         */
        const pendingSnapshot =
            new Map(pendingMissionData);

        const publicationSnapshot =
            buildPublicationSnapshot();

        const publicationContent =
            serializeMissionData(
                publicationSnapshot
            );

        const publicationHash =
            sha256(publicationContent);

        console.log(
            `Preparing publication: ` +
            `${pendingSnapshot.size} new observations`
        );

        // -----------------------------------------------------
        // Get current GitHub file SHA
        // -----------------------------------------------------

        const githubFile =
            await getGitHubFile();

        const currentFileSha =
            githubFile.sha;

        // -----------------------------------------------------
        // Publish complete JSON
        // -----------------------------------------------------

        await publishToGitHub(
            publicationContent,
            currentFileSha
        );

        console.log(
            "GitHub accepted publication."
        );

        // -----------------------------------------------------
        // Verify GitHub Pages
        // -----------------------------------------------------

        console.log(
            "Waiting for GitHub Pages propagation..."
        );

        await waitForPublicConfirmation(
            publicationHash
        );

        console.log(
            "Public JSON confirmed."
        );

        // -----------------------------------------------------
        // Commit confirmed publication locally
        // -----------------------------------------------------

        savePublishedMissionData(
            publicationSnapshot
        );

        const state =
            loadBridgeState();

        state.last_successful_publication_hash =
            publicationHash;

        state.last_successful_publication_at =
            new Date().toISOString();

        saveBridgeState(state);

        lastSuccessfulPublicationHash =
            publicationHash;

        // -----------------------------------------------------
        // Remove only the frozen pending batch
        // -----------------------------------------------------

        removeConfirmedPendingData(
            pendingSnapshot
        );

        console.log(
            `Publication confirmed. ` +
            `${pendingSnapshot.size} observations committed.`
        );

    } catch (error) {

        /*
         * IMPORTANT:
         *
         * Pending data is NOT cleared on failure.
         *
         * The observations remain in memory and can be
         * included in the next publication attempt.
         */
        console.error(
            "Publication failed:",
            error.message
        );

    } finally {

        publicationInProgress = false;
    }
}


// =========================================================
// COLLECTION
// =========================================================

async function collectOnce() {

    try {

        const payload =
            await fetchStarshipFeed();

        const vehicles =
            extractVehicleData(payload);

        if (vehicles.length === 0) {
            console.warn(
                "Starship feed returned no vehicle data."
            );
            return;
        }

        const ghLaunchId =
            resolveGhLaunchId(vehicles);

        for (const vehicle of vehicles) {

            const missionData = {
                mission: "starship",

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
                    vehicle.mission_time,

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

            addPendingMissionData(
                missionData
            );
        }

        console.log(
            `Collected ${vehicles.length} vehicle observation(s). ` +
            `Pending: ${pendingMissionData.size}`
        );

    } catch (error) {

        console.error(
            "Collection failed:",
            error.message
        );
    }
}


// =========================================================
// STARTUP
// =========================================================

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
    console.log("==============================================");
    console.log("BLACKSTAR DATA BRIDGE");
    console.log("Starship Mission Data Collector");
    console.log("==============================================");
    console.log("");
    console.log(`Source: ${STARSHIP_DATA_URL}`);
    console.log(`Repository: ${GH_REPO_URL}`);
    console.log(`Public JSON: ${GH_PUBLIC_URL}`);
    console.log("");
    console.log("Collection interval: 1 second");
    console.log("Publication interval: event-driven");
    console.log("");

    /*
     * Collection and publication run independently.
     */
    await collectOnce();

    setInterval(
        collectOnce,
        POLL_INTERVAL
    );

    /*
     * Publication controller.
     *
     * This does NOT mean "publish every second."
     * It simply checks whether there is pending work.
     *
     * publicationInProgress prevents overlapping publications.
     */
    setInterval(
        publishPendingData,
        1000
    );
}


startup().catch(error => {

    console.error("");
    console.error(
        "BLACKSTAR DATA BRIDGE FAILED TO START"
    );
    console.error(error.message);
    console.error("");

    process.exit(1);
});