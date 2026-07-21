# SunCharge EV

Is today a good day to charge your EV with solar? A free, weather-driven charging advisor that runs entirely in the browser.

No build step, no API keys, no backend. Just static files:

```
index.html
main.js
style.css
assets/images/   (vehicle thumbnails)
```

## How it works

- Location is geocoded and hourly/daily weather pulled from [Open-Meteo](https://open-meteo.com/) (free, no API key).
- Solar output is estimated from shortwave radiation, panel orientation/tilt, and rain, using the settings you enter in the setup wizard (array size, orientation, tilt, EV battery, charger amps).
- The recommendation engine finds the best charging window for the day and rates each day of the 5-day outlook.
- All settings persist locally via `localStorage` — nothing is sent to a server.

## Run locally

No install needed. Just open `index.html` in a browser, or serve the folder with any static file server, e.g.:

```
npx serve .
```

## Deploy to GitHub Pages

1. Push this folder to a GitHub repo (files at the repo root, or in a `/docs` folder).
2. In the repo, go to **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to "Deploy from a branch" and pick your branch and folder (`/` or `/docs`).
4. Save. Your site will be live at `https://<username>.github.io/<repo>/` within a minute or two.

## Notes

- Solar estimates are weather-model based and typically vary within ±15% of real sky conditions.
- Charging tiers assume a single-phase home charger; adjust amps/voltage in Settings to match your actual setup.
