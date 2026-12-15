# Drive Log: in-car app (Android Automotive)

Records GPS while the car is on and uploads it to the logger's `/api/points` endpoint.
Volvo's API only reports where the car parked, so this is where the routes for the heatmap come from.

## Configure

Create `android/local.properties` (git-ignored). Android Studio adds `sdk.dir` itself.

```
drivelog.ingestUrl=https://<your-subdomain>/api/points
drivelog.ingestToken=<same value as INGEST_TOKEN in the server's .env>
```

## Build and install on the car

1. Open `android/` in Android Studio and let it sync. Accept any suggested AGP/Kotlin bumps.
2. **Build > Generate Signed App Bundle** (release) with your upload key.
3. Play Console: create the app (package `com.github.alex40144.drivelog`), go to **Test and release > Advanced settings > Form factors**, add **Android Automotive OS**, then upload the bundle to the **Android Automotive OS internal testing** track. Internal testing has no form-factor review.
4. Add your Google account as a tester and accept the opt-in link. Install **Drive Log** from Play on the car, which must be signed in with that account.
5. Open Drive Log in the car once. Tap **Allow location**, then **Allow all the time**, so it can start by itself on later drives.

## What it does

- A foreground service takes a GPS fix every 5 s or 10 m, skips fixes worse than 50 m, and queues them in a local SQLite file.
- Every 60 s it uploads queued points in batches of 500 and deletes them only after the server answers 200. Offline drives upload later.
- It starts on boot and whenever the app is opened. The screen shows recording status, the last fix, the queue size and the last upload result.
