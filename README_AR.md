# Match Predictor AI

- Android app source is in `app/`.
- Backend source is in `backend/`.
- Root `server.js` and `package.json` are retained for the current Render service deployment (Root Directory left blank).
- Android app is configured to call `https://matchpredictorai.onrender.com/`.

## Build APK
GitHub Actions workflow: Actions -> Build Android APK -> Run workflow. Download `MatchPredictorAI-debug-apk` from the completed run's Artifacts.

## Render
Keep Root Directory blank. Build Command: `npm install`. Start Command: `npm start`. Keep `API_FOOTBALL_KEY` in Render Environment Variables only.
