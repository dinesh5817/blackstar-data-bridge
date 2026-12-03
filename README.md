# Blackstar Data Bridge

Blackstar Data Bridge is the external telemetry collection and
publication layer for **Blackstar Mission Intelligence**.

It continuously collects live Starship telemetry from SpaceX, extracts
the MissionData required by Blackstar, checks whether each observation
already exists, temporarily buffers unpublished observations, and
publishes the complete MissionData history through GitHub.

The Bridge is deliberately separate from Blackstar itself.

Blackstar consumes the published data. The Bridge does not implement
Blackstar's dashboards, mission intelligence, database, or application
logic.

## Architecture

``` text
SpaceX Starship Telemetry
          │
          ▼
     bridge.js
          │
          ├── Fetch telemetry every 1 second
          │
          ├── Extract MissionData
          │
          ├── Resolve Starship flight identity
          │
          ├── Check whether MissionData already exists
          │
          ▼
  pendingMissionData
  temporary unpublished data
          │
          ▼
  Publication Controller
          │
          ├── Build complete publication snapshot
          │
          ├── Publish through GitHub REST API
          │
          ├── Read the public JSON endpoint
          │
          └── Confirm the published content
          │
          ▼
    mission_data.json
          │
          ▼
      GitHub Pages
          │
          ▼
       Blackstar
```

Collection and publication are intentionally separate.

Telemetry collection continues every second. There is **no fixed GitHub
publication interval**.

A new publication is advanced only after the previous publication has
been confirmed at the public JSON endpoint.

## What the Bridge Does

The Bridge is responsible for:

-   Collecting live Starship telemetry from the SpaceX public feed.
-   Extracting the MissionData fields required by Blackstar.
-   Detecting the current Starship flight epoch.
-   Assigning a Bridge-side `gh_launch_id` to a flight.
-   Checking whether an observation already exists before storing it.
-   Holding newly collected, unpublished MissionData in memory.
-   Combining published history with pending observations into a
    publication snapshot.
-   Publishing the complete JSON through the GitHub REST API.
-   Checking the actual public GitHub Pages JSON after publication.
-   Confirming that the public JSON matches the exact staged
    publication.
-   Keeping only unconfirmed observations in the temporary pending
    buffer.

The Bridge does **not**:

-   Run Blackstar's FastAPI application.
-   Access Blackstar's PostgreSQL database.
-   Use SQLAlchemy.
-   Build Blackstar dashboards.
-   Interpret mission intelligence.
-   Optimize Blackstar application features.
-   Replace Blackstar's ingestion or database logic.

## Data Files

### `data/mission_data.json`

This is the **actual output of the Blackstar Data Bridge**.

It contains the complete MissionData history that has been successfully
published.

Conceptually:

``` json
{
    "mission": "starship",
    "gh_launch_id": "GH-...",
    "mission_data": [
        {
            "vehicle_key": "...",
            "source_generation_time": 0,
            "trajectory_version": 0,
            "gps_time": 0,
            "mission_time": 0,
            "altitude": 0,
            "speed": 0,
            "latitude": 0,
            "longitude": 0,
            "ecef_x": 0,
            "ecef_y": 0,
            "ecef_z": 0,
            "trajectory": [],
            "raw_vehicle_data": {}
        }
    ]
}
```

`mission_data.json` is the data product that Blackstar can consume
independently.

### `data/bridge_state.json`

This is private Bridge operational state.

It is not MissionData and is not part of Blackstar's public data output.

It stores Bridge state such as:

-   Current `gh_launch_id`
-   Hash of the last successfully confirmed publication

### `pendingMissionData`

`pendingMissionData` is an in-memory temporary buffer inside
`bridge.js`.

It contains only MissionData that has not yet been confirmed as part of
the public JSON.

It is not the permanent historical dataset.

## MissionData Existence

The Bridge does not use a separate post-processing deduplication system.

Before an observation is stored, the Bridge checks whether the same
MissionData already exists in either:

1.  The published `mission_data.json` history.
2.  The temporary `pendingMissionData` buffer.

An observation is identified using:

``` text
vehicle_key
gps_time
source_generation_time
```

If that identity already exists, the observation is not staged again.

If it does not exist, it enters the pending buffer.

## Publication Model

The Bridge does not publish on a fixed schedule such as every 5 seconds
or every minute.

Instead:

``` text
Collect continuously
       │
       ▼
Pending data exists
       │
       ▼
Freeze current pending set
       │
       ▼
Build complete JSON
       │
       ▼
PUT through GitHub REST API
       │
       ▼
GET public GitHub Pages JSON
       │
       ├── Not updated → keep waiting
       │
       └── Matches staged JSON
                │
                ▼
        Confirm publication
                │
                ▼
        Update local history
                │
                ▼
        Clear only the
        confirmed pending data
                │
                ▼
        Continue collecting
```

Telemetry that arrives while a publication is propagating remains
outside the frozen publication snapshot and is handled by the next
publication.

This prevents newer observations from being accidentally removed when an
older publication is confirmed.

## Publication Verification

The Bridge calculates a SHA-256 hash from the exact JSON content it
intends to publish.

After the GitHub REST API accepts the update, the Bridge does not assume
that the public GitHub Pages endpoint has updated immediately.

Instead, it repeatedly requests the actual public JSON and compares its
content hash with the staged publication hash.

Only when the hashes match is the publication considered confirmed.

This distinction matters because a successful GitHub API write and an
updated GitHub Pages endpoint are two different events.

## External Data Source

The Bridge currently collects Starship telemetry from SpaceX:

``` text
https://sxcontent9668.blob.core.usgovcloudapi.net/cms-assets/starship_tracker_public.json
```

The telemetry collection interval is:

``` text
1 second
```

The Bridge preserves the telemetry observations required for the
MissionData output rather than replacing the historical record with only
the latest state.

## GitHub Publication

The Bridge uses the GitHub REST API to publish:

``` text
data/mission_data.json
```

Repository:

``` text
https://github.com/dinesh5817/blackstar-data-bridge
```

Public data endpoint:

``` text
https://dinesh5817.github.io/blackstar-data-bridge/data/mission_data.json
```

The public endpoint is the endpoint Blackstar can consume.

## Authentication

The GitHub token is never stored directly in the source code.

The Bridge expects:

``` bash
GH_TOKEN=your_github_token
```

The token must be supplied through the runtime environment.

Do not commit the token to the repository.

## Running the Bridge

The Bridge requires Node.js with support for the Fetch API.

From the repository:

``` bash
node bridge/bridge.js
```

Before starting the Bridge, provide the GitHub token:

``` bash
export GH_TOKEN="your_github_token"
```

On Windows PowerShell:

``` powershell
$env:GH_TOKEN="your_github_token"
node bridge/bridge.js
```

## Repository Structure

``` text
blackstar-data-bridge/
│
├── bridge/
│   └── bridge.js
│
├── data/
│   ├── mission_data.json
│   └── bridge_state.json
│
├── .env
├── .gitignore
├── LICENSE
└── README.md
```

The repository is intentionally small.

The Bridge is a focused external data layer, not a second Blackstar
application.

## Data Flow

The complete data flow is:

``` text
SpaceX
  ↓
Starship telemetry feed
  ↓
bridge.js
  ↓
MissionData extraction
  ↓
Existence check
  ↓
Temporary pending buffer
  ↓
Publication snapshot
  ↓
GitHub REST API
  ↓
GitHub repository
  ↓
GitHub Pages
  ↓
mission_data.json
  ↓
Blackstar
```

## Relationship With Blackstar

Blackstar and the Data Bridge have separate responsibilities.

### Blackstar

Blackstar is responsible for:

-   Mission data ingestion.
-   Database persistence.
-   Launch and mission records.
-   Telemetry processing.
-   Mission events.
-   Historical analysis.
-   Replay.
-   Statistics.
-   Live monitoring.
-   Internal mission intelligence.

### Blackstar Data Bridge

The Bridge is responsible for:

-   Obtaining external telemetry.
-   Preserving observations.
-   Establishing Bridge-side flight identity.
-   Buffering unpublished observations.
-   Publishing the external data product.
-   Verifying that the public publication has actually propagated.

The Bridge therefore acts as an external data source for Blackstar
rather than as part of Blackstar's application logic.

## Design Principles

### Continuous collection

Telemetry collection is independent of publication speed.

A slow publication does not stop the Bridge from collecting new
observations.

### No fixed publication interval

The Bridge does not assume that GitHub Pages will propagate at a
predictable fixed rate.

Publication advances based on successful public verification.

### No duplicate observations

Every incoming observation is checked before it is stored.

### Preserve history

`mission_data.json` represents accumulated published MissionData rather
than only the latest telemetry snapshot.

### Verify the actual public output

The Bridge verifies the data that is actually reachable through the
public endpoint, not merely the response returned by the GitHub API.

### Separate responsibilities

The Bridge handles external data transport and preservation.

Blackstar handles mission intelligence.

## Status

The Blackstar Data Bridge is an active development component of the
Blackstar ecosystem.

Current scope:

``` text
Mission:     Starship
Source:      SpaceX live telemetry
Collection:  1 second
Transport:   GitHub REST API
Public data: GitHub Pages
Output:      mission_data.json
```

The architecture is designed to support additional spacecraft and
missions later without making the Bridge responsible for Blackstar's
application features.

## License

This project is licensed under the MIT License. See `LICENSE` for
details.
