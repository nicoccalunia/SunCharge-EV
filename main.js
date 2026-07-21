// ===========================================================
// weather.js — Open-Meteo geocoding + forecast fetching.
// ===========================================================
const Weather = (() => {
  const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
  const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

  async function geocodeCity(query) {
    if (!query || query.trim().length < 2) return [];
    const url = `${GEOCODE_URL}?name=${encodeURIComponent(query.trim())}&count=6&language=en&format=json`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('Geocoding request failed');
    const data = await res.json();
    return (data.results || []).map((r) => ({
      name: r.name,
      country: r.country || '',
      admin1: r.admin1 || '',
      latitude: r.latitude,
      longitude: r.longitude
    }));
  }

  async function fetchForecast(lat, lon) {
    const params = new URLSearchParams({
      latitude: String(lat),
      longitude: String(lon),
      hourly: [
        'temperature_2m',
        'relative_humidity_2m',
        'precipitation',
        'precipitation_probability',
        'cloud_cover',
        'wind_speed_10m',
        'shortwave_radiation',
        'weather_code'
      ].join(','),
      daily: [
        'weather_code',
        'temperature_2m_max',
        'temperature_2m_min',
        'precipitation_sum',
        'precipitation_probability_max',
        'sunrise',
        'sunset',
        'shortwave_radiation_sum',
        'uv_index_max'
      ].join(','),
      current: [
        'temperature_2m',
        'relative_humidity_2m',
        'precipitation',
        'cloud_cover',
        'wind_speed_10m',
        'weather_code'
      ].join(','),
      timezone: 'auto',
      forecast_days: '6'
    });
    const url = `${FORECAST_URL}?${params.toString()}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('Forecast request failed');
    return res.json();
  }

  const WEATHER_CODES = {
    0:  { label: 'Clear sky',        icon: '☀️' },
    1:  { label: 'Mostly clear',     icon: '🌤️' },
    2:  { label: 'Partly cloudy',    icon: '⛅' },
    3:  { label: 'Overcast',         icon: '☁️' },
    45: { label: 'Fog',              icon: '🌫️' },
    48: { label: 'Icy fog',          icon: '🌫️' },
    51: { label: 'Light drizzle',    icon: '🌦️' },
    53: { label: 'Drizzle',          icon: '🌦️' },
    55: { label: 'Heavy drizzle',    icon: '🌧️' },
    61: { label: 'Light rain',       icon: '🌦️' },
    63: { label: 'Rain',             icon: '🌧️' },
    65: { label: 'Heavy rain',       icon: '🌧️' },
    71: { label: 'Light snow',       icon: '🌨️' },
    73: { label: 'Snow',             icon: '🌨️' },
    75: { label: 'Heavy snow',       icon: '❄️' },
    80: { label: 'Rain showers',     icon: '🌦️' },
    81: { label: 'Rain showers',     icon: '🌧️' },
    82: { label: 'Violent showers',  icon: '⛈️' },
    95: { label: 'Thunderstorm',     icon: '⛈️' },
    96: { label: 'Storm w/ hail',    icon: '⛈️' },
    99: { label: 'Storm w/ hail',    icon: '⛈️' }
  };

  function describeWeatherCode(code) {
    return WEATHER_CODES[code] || { label: 'Unknown', icon: '🌡️' };
  }

  return { geocodeCity, fetchForecast, describeWeatherCode };
})();

// ===========================================================
// solarEstimator.js — weather to estimated production
// ===========================================================
const SolarEstimator = (() => {
  const SYSTEM_EFFICIENCY = 0.78;

  const ORIENTATION_FACTOR = {
    South: 1.00,
    East:  0.95,
    West:  0.95,
    North: 0.85
  };

  function tiltFactor(tiltDeg, latitudeDeg) {
    const optimal = Math.abs(latitudeDeg);
    const delta = Math.abs(Number(tiltDeg) - optimal);
    return Math.max(0.85, 1 - delta * 0.004);
  }

  function rainFactor(precipMM) {
    if (!precipMM || precipMM <= 0) return 1;
    return Math.max(0.55, 1 - precipMM * 0.07);
  }

  function estimateHourKW(radiationWm2, solarCfg, latitude, precipMM) {
    const orientationF = ORIENTATION_FACTOR[solarCfg.orientation] ?? 1.0;
    const tiltF = tiltFactor(solarCfg.tilt, latitude);
    const rainF = rainFactor(precipMM);
    const irradianceFraction = Math.max(0, radiationWm2) / 1000;
    let kw = solarCfg.arrayKW * irradianceFraction * SYSTEM_EFFICIENCY * orientationF * tiltF * rainF;
    kw = Math.max(0, Math.min(kw, solarCfg.arrayKW));
    return kw;
  }

  function buildHourlySeries(hourly, solarCfg, latitude) {
    const out = [];
    for (let i = 0; i < hourly.time.length; i++) {
      const radiation = hourly.shortwave_radiation?.[i] ?? 0;
      const precip = hourly.precipitation?.[i] ?? 0;
      const cloud = hourly.cloud_cover?.[i] ?? 0;
      const kw = estimateHourKW(radiation, solarCfg, latitude, precip);
      out.push({
        time: hourly.time[i],
        kw: Math.round(kw * 100) / 100,
        cloud,
        precip,
        precipProb: hourly.precipitation_probability?.[i] ?? null,
        radiation,
        temp: hourly.temperature_2m?.[i] ?? null,
        weatherCode: hourly.weather_code?.[i] ?? null
      });
    }
    return out;
  }

  function totalKWh(hourlyEntries) {
    return hourlyEntries.reduce((sum, h) => sum + h.kw, 0);
  }

  return { estimateHourKW, buildHourlySeries, totalKWh, ORIENTATION_FACTOR };
})();

// ===========================================================
// recommendationEngine.js — charging recommendations
// ===========================================================
const RecommendationEngine = (() => {
  const HEAVY_RAIN_MM = 4;

  function recommendedCurrent(solarKW, evCfg, precipMM) {
    const demandKW = (evCfg.maxCurrentA * evCfg.voltage) / 1000;
    if (precipMM >= HEAVY_RAIN_MM) return { amps: 0, tier: 'delay' };
    if (solarKW >= demandKW) return { amps: evCfg.maxCurrentA, tier: 'excellent' };
    if (solarKW >= demandKW * 0.6) return { amps: Math.round(evCfg.maxCurrentA * 0.75), tier: 'good' };
    if (solarKW >= demandKW * 0.3) return { amps: Math.round(evCfg.maxCurrentA * 0.5), tier: 'fair' };
    return { amps: 0, tier: 'poor' };
  }

  function annotateHours(series, evCfg, isDaylight) {
    return series.map(h => {
      const daylight = isDaylight(h.time);
      if (!daylight) {
        return { ...h, tier: 'night', amps: 0 };
      }
      const rec = recommendedCurrent(h.kw, evCfg, h.precip);
      return { ...h, tier: rec.tier, amps: rec.amps };
    });
  }

  function findBestWindow(annotatedHoursList) {
    const GOOD_TIERS = new Set(['excellent', 'good']);
    let bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
    for (let i = 0; i < annotatedHoursList.length; i++) {
      if (GOOD_TIERS.has(annotatedHoursList[i].tier)) {
        if (curLen === 0) curStart = i;
        curLen++;
        if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; }
      } else {
        curLen = 0;
      }
    }
    if (bestStart === -1) return null;
    const hours = annotatedHoursList.slice(bestStart, bestStart + bestLen);
    return {
      start: hours[0].time,
      end: hours[hours.length - 1].time,
      hours,
      solarKWh: hours.reduce((s, h) => s + h.kw, 0),
      peakAmps: Math.max(...hours.map(h => h.amps)),
      medianAmps: (() => {
        const sorted = [...hours.map(h => h.amps)].sort((a, b) => a - b);
        if (sorted.length === 0) return 0;
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 !== 0 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
      })()
    };
  }

  function rateDay(dailyKWh, arrayKW, daylightHours) {
    const theoreticalMax = arrayKW * Math.max(daylightHours, 1) * 0.62;
    const pct = theoreticalMax > 0 ? dailyKWh / theoreticalMax : 0;
    if (pct >= 0.75) return { rating: 'excellent', label: 'Excellent Day', pct };
    if (pct >= 0.55) return { rating: 'good', label: 'Good Day', pct };
    if (pct >= 0.35) return { rating: 'fair', label: 'Fair Day', pct };
    if (pct >= 0.18) return { rating: 'poor', label: 'Poor Day', pct };
    return { rating: 'none', label: 'Not Recommended', pct };
  }

  function explainDay(dayRating, todayHours, bestWindow) {
    const avgCloud = Math.round(todayHours.reduce((s, h) => s + (h.cloud || 0), 0) / Math.max(todayHours.length, 1));
    const rainHours = todayHours.filter(h => h.precip >= HEAVY_RAIN_MM);
    if (rainHours.length) {
      const first = rainHours[0];
      const t = new Date(first.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      return `Heavy rain expected around ${t}. ${bestWindow ? 'Charge during the window below before conditions turn.' : 'Consider delaying charging until tomorrow.'}`;
    }
    if (dayRating.rating === 'excellent' || dayRating.rating === 'good') {
      return `Cloud cover averages ${avgCloud}% today, and estimated solar output comfortably covers your charger's demand during the window below.`;
    }
    if (dayRating.rating === 'fair') {
      return `Cloud cover averages ${avgCloud}% today. Solar output partially covers charging demand — expect a mix of solar and a little grid power.`;
    }
    if (dayRating.rating === 'poor') {
      return `Cloud cover averages ${avgCloud}% today, keeping solar output low. Charging will lean heavily on the grid.`;
    }
    return `Overcast, rainy conditions expected (cloud cover ~${avgCloud}%). Solar contribution today will be minimal — best to wait for a clearer day if you can.`;
  }

  return { annotateHours, findBestWindow, rateDay, explainDay, HEAVY_RAIN_MM };
})();

function escapeHTML(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function getVehicleCategoryName(evName) {
  const name = (evName || '').trim();
  const nameLower = name.toLowerCase();

  if (nameLower === 'custom ev' || !nameLower) {
    return 'Custom / Undefined';
  }
  if (nameLower.includes('atto 3') || nameLower.includes('ej6') || nameLower.includes('vf5') || nameLower.includes('vf 5') || nameLower.includes('mpv 7')) {
    return 'SUV';
  }
  if (nameLower.includes('dolphin') || nameLower.includes('seagull') || nameLower.includes('ex2') || nameLower.includes('mg4') || nameLower.includes('bingo')) {
    return 'Hatchback';
  }
  if (nameLower.includes('emax 7')) {
    return 'MPV';
  }
  if (nameLower.includes('lumin') || nameLower.includes('ice cream') || nameLower.includes('macaron')) {
    return 'Micro Car';
  }
  if (nameLower.includes('rd6') || nameLower.includes('radar')) {
    return 'Pickup Truck';
  }
  if (nameLower.includes('vf3') || nameLower.includes('vf 3')) {
    return 'Subcompact CUV';
  }
  return 'Custom / Undefined';
}

function getVehicleThumbnailHTML(evName) {
  const nameLower = (evName || '').toLowerCase().replace(/\s+/g, '');

  let imgPath = '';
  if (nameLower.includes('atto3')) {
    imgPath = 'assets/images/byd_atto_3_1784293998798.jpg';
  } else if (nameLower.includes('dolphin')) {
    imgPath = 'assets/images/byd_dolphin_1784294021320.jpg';
  } else if (nameLower.includes('emax7') || nameLower.includes('emax')) {
    imgPath = 'assets/images/byd_emax_7_1784294030905.jpg';
  } else if (nameLower.includes('seagull')) {
    imgPath = 'assets/images/byd_seagull_1784294040857.jpg';
  } else if (nameLower.includes('lumin')) {
    imgPath = 'assets/images/changan_lumin_1784294050879.jpg';
  } else if (nameLower.includes('ex2')) {
    imgPath = 'assets/images/geely_ex2_1784294059728.jpg';
  } else if (nameLower.includes('ej6') || nameLower.includes('jaecoo')) {
    imgPath = 'assets/images/jaecoo_ej6_1784294070699.jpg';
  } else if (nameLower.includes('icecream')) {
    imgPath = 'assets/images/jetour_icecream_1784294080807.jpg';
  } else if (nameLower.includes('mg4')) {
    imgPath = 'assets/images/mg4_ev_1784294100286.jpg';
  } else if (nameLower.includes('rd6') || nameLower.includes('radar')) {
    imgPath = 'assets/images/radar_rd6_1784294110419.jpg';
  } else if (nameLower.includes('vf3')) {
    imgPath = 'assets/images/vinfast_vf3_1784294121531.jpg';
  } else if (nameLower.includes('vf5')) {
    imgPath = 'assets/images/vinfast_vf5_1784294134180.jpg';
  } else if (nameLower.includes('mpv7') || nameLower.includes('mpv')) {
    imgPath = 'assets/images/vinfast_mpv7_1784294143668.jpg';
  } else if (nameLower.includes('macaron')) {
    imgPath = 'assets/images/wuling_macaron_1784294153243.jpg';
  } else if (nameLower.includes('bingo')) {
    imgPath = 'assets/images/wuling_bingo_1784294163450.jpg';
  } else {
    imgPath = 'assets/images/custom_ev_1784294174000.jpg';
  }

  return `<img src="${imgPath}" alt="${escapeHTML(evName || 'Custom EV')}" class="vehicle-thumb-img" referrerPolicy="no-referrer" />`;
}

// ===========================================================
// settings.js — localStorage persistence, onboarding wizard
// ===========================================================
const Settings = (() => {
  const STORAGE_KEY = 'solarChargingAdvisor_settings_v1';

  const DEFAULTS = {
    location: { city: '', country: '', latitude: null, longitude: null },
    solar: {
      arrayKW: 6,
      orientation: 'South',
      tilt: 10,
      batteryKWh: null,
      maxInverterKW: null
    },
    ev: {
      vehicleName: '',
      batteryKWh: 60,
      rangeKM: 350,
      maxCurrentA: 16,
      voltage: 220,
      efficiencyPct: 90,
      dailyChargeTargetKWh: null
    },
    theme: 'auto',
    developerMode: false
  };

  const POPULAR_EVS = [
    { name: 'Custom EV', batteryKWh: 60, rangeKM: 350, maxCurrentA: 16, voltage: 220, efficiencyPct: 90 },
    { name: 'BYD Atto 3', batteryKWh: 60.5, rangeKM: 480, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'BYD Dolphin', batteryKWh: 44.9, rangeKM: 405, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'BYD eMax 7', batteryKWh: 71.8, rangeKM: 530, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'BYD Seagull', batteryKWh: 38.88, rangeKM: 405, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'Changan Lumin', batteryKWh: 17.65, rangeKM: 210, maxCurrentA: 10, voltage: 220, efficiencyPct: 90 },
    { name: 'Geely EX2', batteryKWh: 30, rangeKM: 300, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'JAECOO EJ6', batteryKWh: 65.69, rangeKM: 410, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'Jetour Ice Cream EV', batteryKWh: 13.9, rangeKM: 170, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'MG4 EV', batteryKWh: 51, rangeKM: 350, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'Radar RD6 Econ', batteryKWh: 63, rangeKM: 327, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'Vinfast VF3', batteryKWh: 18.64, rangeKM: 210, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'Vinfast VF5', batteryKWh: 37.2, rangeKM: 326, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'Vinfast MPV 7', batteryKWh: 59.6, rangeKM: 400, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 },
    { name: 'Wuling Macaron', batteryKWh: 13.9, rangeKM: 170, maxCurrentA: 10, voltage: 220, efficiencyPct: 90 },
    { name: 'Wuling Bingo', batteryKWh: 31.9, rangeKM: 333, maxCurrentA: 32, voltage: 220, efficiencyPct: 90 }
  ];

  const CHARGER_PRESETS = [
    { name: '2 kW Charger (10Amp Model)', amps: 10, volts: 220 },
    { name: '3.5 kW Charger (16Amp Model) - Most Chargers', amps: 16, volts: 220 },
    { name: '7 kW Charger Home Wallbox (32Amp Model)', amps: 32, volts: 220 },
    { name: 'Custom Charging Speed', amps: null, volts: null }
  ];

  function getChargerNote(evName) {
    const car = POPULAR_EVS.find(c => c.name === evName);
    const isMicro = car && car.batteryKWh < 32 && evName !== 'Custom EV';

    if (isMicro) {
      return {
        html: `💡 <b>Ultra-Micro EV:</b> Small EVs like the ${evName} typically draw 8A to 10A (~1.7 to 2.2 kW). Since they draw lower current, you can safely charge them using a standard household outlet without upgrading your breaker panel.`,
        borderColor: 'var(--green-soft)'
      };
    }

    return {
      html: `⚡ <b>Standard EV Charging:</b> Mainstream BEVs usually come with a 16A portable charger (~3.5 kW). Standard domestic PH outlets are only rated for 10-12A continuous load. Running at 16A safely requires a dedicated industrial blue socket (commando plug) wired directly to your breaker panel with a 20A fuse.`,
      borderColor: 'var(--card-border)'
    };
  }

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return {
        ...DEFAULTS,
        ...parsed,
        location: { ...DEFAULTS.location, ...(parsed.location || {}) },
        solar: { ...DEFAULTS.solar, ...(parsed.solar || {}) },
        ev: { ...DEFAULTS.ev, ...(parsed.ev || {}) }
      };
    } catch {
      return null;
    }
  }

  function save(settings) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  }

  function clear() {
    localStorage.removeItem(STORAGE_KEY);
  }

  function isComplete(settings) {
    return !!(settings && settings.location.latitude != null && settings.location.longitude != null
      && settings.solar.arrayKW && settings.ev.maxCurrentA);
  }

  function initWizard(onComplete) {
    const overlay = document.getElementById('wizard-overlay');
    const body = document.getElementById('wizard-body');
    const dots = document.getElementById('wizard-dots');
    const backBtn = document.getElementById('wizard-back');
    const nextBtn = document.getElementById('wizard-next');

    let step = 0;
    let draft = JSON.parse(JSON.stringify(load() || DEFAULTS));
    let geocodeResults = [];
    let geocodeTimer = null;

    const steps = ['location', 'solar', 'ev', 'review'];

    function renderDots() {
      dots.innerHTML = steps.map((_, i) => `<span class="${i === step ? 'active' : ''}"></span>`).join('');
    }

    function renderLocationStep() {
      body.innerHTML = `
        <div class="step-title">Where's your system?</div>
        <div class="step-sub">We use this to pull local weather and sun position — free, no account needed.</div>
        <div class="field">
          <label for="w-city">Search city</label>
          <input id="w-city" type="text" placeholder="e.g. Quezon City" autocomplete="off"
            value="${escapeHTML(draft.location.city)}">
          <div class="field-hint" id="w-geo-hint"></div>
        </div>
        <div id="w-geo-results"></div>
        <div class="settings-section-title">Or enter coordinates directly</div>
        <div class="field-row">
          <div class="field"><label for="w-lat">Latitude</label>
            <input id="w-lat" type="number" step="0.0001" value="${draft.location.latitude ?? ''}"></div>
          <div class="field"><label for="w-lon">Longitude</label>
            <input id="w-lon" type="number" step="0.0001" value="${draft.location.longitude ?? ''}"></div>
        </div>
      `;
      const cityInput = document.getElementById('w-city');
      const resultsBox = document.getElementById('w-geo-results');
      const hint = document.getElementById('w-geo-hint');

      cityInput.addEventListener('input', () => {
        clearTimeout(geocodeTimer);
        const q = cityInput.value;
        hint.textContent = '';
        geocodeTimer = setTimeout(async () => {
          if (q.trim().length < 2) { resultsBox.innerHTML = ''; return; }
          hint.textContent = 'Searching…';
          try {
            geocodeResults = await Weather.geocodeCity(q);
            hint.textContent = geocodeResults.length ? '' : 'No matches — try a nearby larger city.';
            resultsBox.innerHTML = geocodeResults.map((r, i) => `
              <div class="chip-opt geo-result" data-idx="${i}" style="display:block;margin-bottom:6px;">
                ${escapeHTML(r.name)}${r.admin1 ? ', ' + escapeHTML(r.admin1) : ''}, ${escapeHTML(r.country)}
              </div>`).join('');
            resultsBox.querySelectorAll('.geo-result').forEach(el => {
              el.addEventListener('click', () => {
                const r = geocodeResults[Number(el.dataset.idx)];
                draft.location.city = r.name;
                draft.location.country = r.country;
                draft.location.latitude = r.latitude;
                draft.location.longitude = r.longitude;
                document.getElementById('w-lat').value = r.latitude;
                document.getElementById('w-lon').value = r.longitude;
                resultsBox.querySelectorAll('.geo-result').forEach(x => x.classList.remove('selected'));
                el.classList.add('selected');
              });
            });
          } catch {
            hint.textContent = 'Could not reach the geocoding service. Enter coordinates manually below.';
          }
        }, 400);
      });
    }

    function renderSolarStep() {
      body.innerHTML = `
        <div class="step-title">How big is your solar system?</div>
        <div class="step-sub">Select a preset size, or choose "Other" to enter a custom value.</div>
        
        <div class="field">
          <div class="chip-select" id="w-solar-presets" style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
            ${[3, 5, 6, 8, 10].map(kw => `<div class="chip-opt solar-preset-btn ${draft.solar.arrayKW === kw ? 'selected' : ''}" data-val="${kw}">${kw} kW</div>`).join('')}
            <div class="chip-opt solar-preset-btn ${![3, 5, 6, 8, 10].includes(draft.solar.arrayKW) ? 'selected' : ''}" data-val="other">Other</div>
          </div>
        </div>

        <div class="field" id="w-solar-custom-field" style="${[3, 5, 6, 8, 10].includes(draft.solar.arrayKW) ? 'display:none;' : ''}">
          <label for="w-array">Array size (kW)</label>
          <input id="w-array" type="number" step="0.1" min="0.5" value="${draft.solar.arrayKW}">
        </div>

        <details class="advanced-details">
          <summary class="details-summary">
            <span>Advanced Solar & Battery Settings</span>
            <span>▼</span>
          </summary>
          <div class="stack-gap-sm">
            <div class="field">
              <label>Panel orientation</label>
              <div class="chip-select" id="w-orientation">
                ${['North', 'East', 'South', 'West'].map(o => `<div class="chip-opt ${draft.solar.orientation === o ? 'selected' : ''}" data-val="${o}">${o}</div>`).join('')}
              </div>
            </div>
            <div class="field">
              <label for="w-tilt">Panel tilt (degrees)</label>
              <input id="w-tilt" type="number" min="0" max="60" value="${draft.solar.tilt}">
            </div>
            <div class="field">
              <label for="w-battery">Home battery capacity (kWh, optional)</label>
              <input id="w-battery" type="number" step="0.1" value="${draft.solar.batteryKWh || ''}">
            </div>
          </div>
        </details>
      `;

      const solarPresets = document.getElementById('w-solar-presets');
      const arrayInput = document.getElementById('w-array');
      const customField = document.getElementById('w-solar-custom-field');

      solarPresets.querySelectorAll('.solar-preset-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          solarPresets.querySelectorAll('.solar-preset-btn').forEach(b => b.classList.remove('selected'));
          btn.classList.add('selected');
          const val = btn.dataset.val;
          if (val === 'other') {
            customField.style.display = 'block';
          } else {
            customField.style.display = 'none';
            arrayInput.value = val;
            draft.solar.arrayKW = parseFloat(val);
          }
        });
      });

      document.getElementById('w-orientation').querySelectorAll('.chip-opt').forEach(el => {
        el.addEventListener('click', () => {
          document.querySelectorAll('#w-orientation .chip-opt').forEach(x => x.classList.remove('selected'));
          el.classList.add('selected');
          draft.solar.orientation = el.dataset.val;
        });
      });
    }

    function renderEvStep() {
      let activeChargerIdx = CHARGER_PRESETS.length - 1;
      for (let i = 0; i < CHARGER_PRESETS.length - 1; i++) {
        if (CHARGER_PRESETS[i].amps === draft.ev.maxCurrentA && CHARGER_PRESETS[i].volts === draft.ev.voltage) {
          activeChargerIdx = i;
          break;
        }
      }

      const matchedPreset = POPULAR_EVS.find(ev => 
        ev.name !== 'Custom EV' &&
        ev.batteryKWh === draft.ev.batteryKWh &&
        ev.rangeKM === draft.ev.rangeKM &&
        ev.maxCurrentA === draft.ev.maxCurrentA &&
        ev.voltage === draft.ev.voltage &&
        ev.efficiencyPct === draft.ev.efficiencyPct
      );
      const activePresetName = matchedPreset ? matchedPreset.name : 'Custom EV';

      body.innerHTML = `
        <div class="step-title">Your EV & Charger</div>
        <div class="step-sub">Choose your EV and your charger. Advanced specs are fully customizable below.</div>
        
        <div class="field">
          <label for="w-preset-ev">Choose your EV</label>
          <select id="w-preset-ev">
            ${POPULAR_EVS.map(ev => `<option value="${ev.name}" ${ev.name === activePresetName ? 'selected' : ''}>${ev.name}</option>`).join('')}
          </select>
          <div id="w-ev-thumbnail-container" class="thumbnail-container"></div>
        </div>

        <div class="field">
          <label for="w-preset-charger">Choose your Charger Speed</label>
          <select id="w-preset-charger">
            ${CHARGER_PRESETS.map((ch, i) => `<option value="${i}" ${i === activeChargerIdx ? 'selected' : ''}>${ch.name}</option>`).join('')}
          </select>
        </div>

        <div id="charger-note-box" class="note-box"></div>

        <details class="advanced-details">
          <summary class="details-summary">
            <span>Advanced Vehicle & Charger Specs</span>
            <span>▼</span>
          </summary>
          <div class="stack-gap-sm">
            <div class="field">
              <label for="w-vehicle">Vehicle name</label>
              <input id="w-vehicle" type="text" placeholder="e.g. Radar RD6" value="${escapeHTML(draft.ev.vehicleName)}">
            </div>
            <div class="field-row">
              <div class="field"><label for="w-evbatt">EV battery capacity (kWh)</label>
                <input id="w-evbatt" type="number" step="0.1" value="${draft.ev.batteryKWh}"></div>
              <div class="field"><label for="w-range">Full range (km)</label>
                <input id="w-range" type="number" value="${draft.ev.rangeKM}"></div>
            </div>
            <div class="field-row">
              <div class="field"><label for="w-amps">Max current (A)</label>
                <input id="w-amps" type="number" value="${draft.ev.maxCurrentA}"></div>
              <div class="field"><label for="w-volts">Charging voltage (V)</label>
                <input id="w-volts" type="number" value="${draft.ev.voltage}"></div>
            </div>
            <div class="field-row">
              <div class="field"><label for="w-eff">Charging efficiency (%)</label>
                <input id="w-eff" type="number" value="${draft.ev.efficiencyPct}"></div>
              <div class="field"><label for="w-target">Daily charge target (kWh, optional)</label>
                <input id="w-target" type="number" step="0.1" value="${draft.ev.dailyChargeTargetKWh || ''}"></div>
            </div>
          </div>
        </details>
      `;

      const presetSelect = document.getElementById('w-preset-ev');
      const chargerSelect = document.getElementById('w-preset-charger');

      const vehicleInput = document.getElementById('w-vehicle');
      const batteryInput = document.getElementById('w-evbatt');
      const rangeInput = document.getElementById('w-range');
      const ampsInput = document.getElementById('w-amps');
      const voltsInput = document.getElementById('w-volts');
      const effInput = document.getElementById('w-eff');

      function updateEvThumbnail() {
        const container = document.getElementById('w-ev-thumbnail-container');
        if (!container) return;
        const evName = presetSelect.value;
        container.innerHTML = `
          <div class="vehicle-thumb-preview">
            ${getVehicleThumbnailHTML(evName)}
          </div>
          <div class="vehicle-name-label">${evName || 'Custom EV'}</div>
          <div class="category-badge-sm">${getVehicleCategoryName(evName)}</div>
        `;
      }

      function updateChargerNote() {
        const noteBox = document.getElementById('charger-note-box');
        if (!noteBox) return;
        const note = getChargerNote(presetSelect.value);
        noteBox.innerHTML = note.html;
        noteBox.style.borderColor = note.borderColor;
      }

      presetSelect.addEventListener('change', () => {
        const selectedVal = presetSelect.value;
        const car = POPULAR_EVS.find(ev => ev.name === selectedVal);
        if (car && car.name !== 'Custom EV') {
          vehicleInput.value = car.name;
          batteryInput.value = String(car.batteryKWh);
          rangeInput.value = String(car.rangeKM);
          if (chargerSelect.value === String(CHARGER_PRESETS.length - 1)) {
            ampsInput.value = String(car.maxCurrentA);
            voltsInput.value = String(car.voltage);
          }
          effInput.value = String(car.efficiencyPct);
        } else if (selectedVal === 'Custom EV') {
          vehicleInput.value = '';
        }
        updateChargerNote();
        updateEvThumbnail();
      });

      chargerSelect.addEventListener('change', () => {
        const idx = parseInt(chargerSelect.value);
        const charger = CHARGER_PRESETS[idx];
        if (charger && charger.amps !== null) {
          ampsInput.value = String(charger.amps);
          voltsInput.value = String(charger.volts);
        }
        updateChargerNote();
      });

      updateChargerNote();
      updateEvThumbnail();
    }

    function renderReviewStep() {
      const s = draft;
      body.innerHTML = `
        <div class="step-title">Ready to go</div>
        <div class="step-sub">Confirm the details below. You can change any of this later in Settings.</div>
        <div class="field-hint" style="line-height:1.9;">
          <b>Location:</b> ${s.location.city ? escapeHTML(s.location.city) : `${s.location.latitude}, ${s.location.longitude}`}${s.location.country ? ', ' + escapeHTML(s.location.country) : ''}<br>
          <b>Array:</b> ${s.solar.arrayKW} kW, ${s.solar.orientation}-facing, ${s.solar.tilt}° tilt<br>
          <b>Home System:</b> ${s.solar.batteryKWh ? `${s.solar.batteryKWh} kWh battery` : 'No home battery'}<br>
          <b>EV:</b> ${escapeHTML(s.ev.vehicleName) || 'Your EV'} — ${s.ev.batteryKWh} kWh, ${s.ev.maxCurrentA}A @ ${s.ev.voltage}V
        </div>
      `;
    }

    function readStepInputs() {
      if (steps[step] === 'location') {
        draft.location.latitude = parseFloat(document.getElementById('w-lat').value) || null;
        draft.location.longitude = parseFloat(document.getElementById('w-lon').value) || null;
        if (!draft.location.city && document.getElementById('w-city').value) {
          draft.location.city = document.getElementById('w-city').value;
        }
      } else if (steps[step] === 'solar') {
        draft.solar.arrayKW = parseFloat(document.getElementById('w-array').value) || DEFAULTS.solar.arrayKW;
        draft.solar.tilt = parseFloat(document.getElementById('w-tilt').value) || 0;
        draft.solar.batteryKWh = parseFloat(document.getElementById('w-battery').value) || null;
      } else if (steps[step] === 'ev') {
        draft.ev.vehicleName = document.getElementById('w-vehicle').value;
        draft.ev.batteryKWh = parseFloat(document.getElementById('w-evbatt').value) || DEFAULTS.ev.batteryKWh;
        draft.ev.rangeKM = parseFloat(document.getElementById('w-range').value) || DEFAULTS.ev.rangeKM;
        draft.ev.maxCurrentA = parseFloat(document.getElementById('w-amps').value) || DEFAULTS.ev.maxCurrentA;
        draft.ev.voltage = parseFloat(document.getElementById('w-volts').value) || DEFAULTS.ev.voltage;
        draft.ev.efficiencyPct = parseFloat(document.getElementById('w-eff').value) || DEFAULTS.ev.efficiencyPct;
        draft.ev.dailyChargeTargetKWh = parseFloat(document.getElementById('w-target').value) || null;
      }
    }

    function validateStep() {
      if (steps[step] === 'location') {
        return draft.location.latitude != null && draft.location.longitude != null;
      }
      if (steps[step] === 'solar') {
        return draft.solar.arrayKW > 0;
      }
      if (steps[step] === 'ev') {
        return draft.ev.batteryKWh > 0 && draft.ev.maxCurrentA > 0 && draft.ev.voltage > 0;
      }
      return true;
    }

    function renderStep() {
      renderDots();
      backBtn.disabled = step === 0;
      nextBtn.textContent = step === steps.length - 1 ? 'Start using it' : 'Next';
      if (steps[step] === 'location') renderLocationStep();
      else if (steps[step] === 'solar') renderSolarStep();
      else if (steps[step] === 'ev') renderEvStep();
      else renderReviewStep();
    }

    nextBtn.onclick = () => {
      readStepInputs();
      if (!validateStep()) {
        nextBtn.classList.add('shake');
        setTimeout(() => nextBtn.classList.remove('shake'), 300);
        return;
      }
      if (step === steps.length - 1) {
        save(draft);
        overlay.classList.add('hidden');
        onComplete(draft);
        return;
      }
      step++;
      renderStep();
    };

    backBtn.onclick = () => {
      if (step === 0) return;
      readStepInputs();
      step--;
      renderStep();
    };

    overlay.classList.remove('hidden');
    renderStep();
  }

  function initSettingsPanel(onSave, onReset) {
    const openBtn = document.getElementById('settings-btn');
    const closeBtn = document.getElementById('settings-close');
    const overlay = document.getElementById('settings-overlay');
    const bodyEl = document.getElementById('settings-body');
    const saveBtn = document.getElementById('settings-save');
    const resetBtn = document.getElementById('settings-reset');

    function render() {
      const s = load() || DEFAULTS;

      let activeChargerIdx = CHARGER_PRESETS.length - 1;
      for (let i = 0; i < CHARGER_PRESETS.length - 1; i++) {
        if (CHARGER_PRESETS[i].amps === s.ev.maxCurrentA && CHARGER_PRESETS[i].volts === s.ev.voltage) {
          activeChargerIdx = i;
          break;
        }
      }

      const matchedPreset = POPULAR_EVS.find(ev => 
        ev.name !== 'Custom EV' &&
        ev.batteryKWh === s.ev.batteryKWh &&
        ev.rangeKM === s.ev.rangeKM &&
        ev.maxCurrentA === s.ev.maxCurrentA &&
        ev.voltage === s.ev.voltage &&
        ev.efficiencyPct === s.ev.efficiencyPct
      );
      const activePresetName = matchedPreset ? matchedPreset.name : 'Custom EV';

      bodyEl.innerHTML = `
        <div class="settings-section-title">Location</div>
        <div class="field"><label for="s-city">City / label</label>
          <input id="s-city" type="text" value="${escapeHTML(s.location.city)}"></div>
        <div class="field-row">
          <div class="field"><label for="s-lat">Latitude</label><input id="s-lat" type="number" step="0.0001" value="${s.location.latitude ?? ''}"></div>
          <div class="field"><label for="s-lon">Longitude</label><input id="s-lon" type="number" step="0.0001" value="${s.location.longitude ?? ''}"></div>
        </div>

        <div class="settings-section-title">Solar & Home System</div>
        <div class="field-row">
          <div class="field"><label for="s-array">Array size (kW)</label><input id="s-array" type="number" step="0.1" value="${s.solar.arrayKW}"></div>
          <div class="field"><label for="s-tilt">Tilt (°)</label><input id="s-tilt" type="number" value="${s.solar.tilt}"></div>
        </div>
        <div class="field"><label for="s-orientation">Orientation</label>
          <select id="s-orientation">
            ${['North', 'East', 'South', 'West'].map(o => `<option value="${o}" ${s.solar.orientation === o ? 'selected' : ''}>${o}</option>`).join('')}
          </select>
        </div>
        <div class="field"><label for="s-battery">Home battery capacity (kWh, optional)</label><input id="s-battery" type="number" step="0.1" value="${s.solar.batteryKWh ?? ''}"></div>

        <div class="settings-section-title">EV & Charger Specs</div>
        <div class="field"><label for="s-preset-ev">Select popular EV model</label>
          <select id="s-preset-ev" class="input-basic">
            ${POPULAR_EVS.map(ev => `<option value="${ev.name}" ${ev.name === activePresetName ? 'selected' : ''}>${ev.name}</option>`).join('')}
          </select>
          <div id="s-ev-thumbnail-container" class="thumbnail-container"></div>
        </div>

        <div class="field"><label for="s-preset-charger">Select Charger Speed</label>
          <select id="s-preset-charger" class="input-basic">
            ${CHARGER_PRESETS.map((ch, i) => `<option value="${i}" ${i === activeChargerIdx ? 'selected' : ''}>${ch.name}</option>`).join('')}
          </select>
        </div>

        <div id="s-charger-note-box" class="note-box"></div>

        <div class="field"><label for="s-vehicle">Vehicle name</label><input id="s-vehicle" type="text" value="${escapeHTML(s.ev.vehicleName)}"></div>
        <div class="field-row">
          <div class="field"><label for="s-evbatt">EV battery capacity (kWh)</label><input id="s-evbatt" type="number" step="0.1" value="${s.ev.batteryKWh}"></div>
          <div class="field"><label for="s-range">Full range (km)</label><input id="s-range" type="number" value="${s.ev.rangeKM}"></div>
        </div>
        <div class="field-row">
          <div class="field"><label for="s-amps">Max current (A)</label><input id="s-amps" type="number" value="${s.ev.maxCurrentA}"></div>
          <div class="field"><label for="s-volts">Voltage (V)</label><input id="s-volts" type="number" value="${s.ev.voltage}"></div>
        </div>
        <div class="field-row">
          <div class="field"><label for="s-eff">Efficiency (%)</label><input id="s-eff" type="number" value="${s.ev.efficiencyPct}"></div>
          <div class="field"><label for="s-target">Daily charge target (kWh, optional)</label><input id="s-target" type="number" step="0.1" value="${s.ev.dailyChargeTargetKWh ?? ''}"></div>
        </div>

        <div class="settings-section-title">Developer Options</div>
        <div class="field" style="display: flex; align-items: center; gap: 10px; margin-top: 4px;">
          <input id="s-devmode" type="checkbox" ${s.developerMode ? 'checked' : ''} style="width: 16px; height: 16px; cursor: pointer; margin: 0;">
          <label for="s-devmode" style="margin: 0; cursor: pointer; font-size: 13px; font-weight: 500; color: var(--text);">Enable Developer Mode (Simulator & Live Logs)</label>
        </div>
      `;

      // Set up interactive presets in Settings overlay
      const presetSelect = document.getElementById('s-preset-ev');
      const chargerSelect = document.getElementById('s-preset-charger');
      const vehicleInput = document.getElementById('s-vehicle');
      const batteryInput = document.getElementById('s-evbatt');
      const rangeInput = document.getElementById('s-range');
      const ampsInput = document.getElementById('s-amps');
      const voltsInput = document.getElementById('s-volts');
      const effInput = document.getElementById('s-eff');

      function updateSettingsEvThumbnail() {
        const container = document.getElementById('s-ev-thumbnail-container');
        if (!container) return;
        const evName = presetSelect.value;
        container.innerHTML = `
          <div class="vehicle-thumb-preview">
            ${getVehicleThumbnailHTML(evName)}
          </div>
          <div class="vehicle-name-label">${evName || 'Custom EV'}</div>
          <div class="category-badge-sm">${getVehicleCategoryName(evName)}</div>
        `;
      }

      function updateSettingsChargerNote() {
        const noteBox = document.getElementById('s-charger-note-box');
        if (!noteBox) return;
        const note = getChargerNote(presetSelect.value);
        noteBox.innerHTML = note.html;
        noteBox.style.borderColor = note.borderColor;
      }

      presetSelect.addEventListener('change', () => {
        const selectedVal = presetSelect.value;
        const car = POPULAR_EVS.find(ev => ev.name === selectedVal);
        if (car && car.name !== 'Custom EV') {
          vehicleInput.value = car.name;
          batteryInput.value = String(car.batteryKWh);
          rangeInput.value = String(car.rangeKM);
          ampsInput.value = String(car.maxCurrentA);
          voltsInput.value = String(car.voltage);
          effInput.value = String(car.efficiencyPct);

          // Find if there's a matching charger preset
          let activeChIdx = CHARGER_PRESETS.length - 1;
          for (let i = 0; i < CHARGER_PRESETS.length - 1; i++) {
            if (CHARGER_PRESETS[i].amps === car.maxCurrentA && CHARGER_PRESETS[i].volts === car.voltage) {
              activeChIdx = i;
              break;
            }
          }
          chargerSelect.value = String(activeChIdx);

        } else if (selectedVal === 'Custom EV') {
          vehicleInput.value = '';
        }
        updateSettingsChargerNote();
        updateSettingsEvThumbnail();
      });

      chargerSelect.addEventListener('change', () => {
        const idx = parseInt(chargerSelect.value);
        const charger = CHARGER_PRESETS[idx];
        if (charger && charger.amps !== null) {
          ampsInput.value = String(charger.amps);
          voltsInput.value = String(charger.volts);
        }
        updateSettingsChargerNote();
      });

      const inputs = [vehicleInput, batteryInput, rangeInput, ampsInput, voltsInput, effInput];
      inputs.forEach(input => {
        input.addEventListener('input', () => {
          const currentBatt = parseFloat(batteryInput.value) || 0;
          const currentRange = parseFloat(rangeInput.value) || 0;
          const currentAmps = parseFloat(ampsInput.value) || 0;
          const currentVolts = parseFloat(voltsInput.value) || 0;
          const currentEff = parseFloat(effInput.value) || 0;

          const matched = POPULAR_EVS.find(ev => 
            ev.name !== 'Custom EV' &&
            ev.batteryKWh === currentBatt &&
            ev.rangeKM === currentRange &&
            ev.maxCurrentA === currentAmps &&
            ev.voltage === currentVolts &&
            ev.efficiencyPct === currentEff
          );

          presetSelect.value = matched ? matched.name : 'Custom EV';

          // Sync charger preset selection
          let activeChIdx = CHARGER_PRESETS.length - 1;
          for (let i = 0; i < CHARGER_PRESETS.length - 1; i++) {
            if (CHARGER_PRESETS[i].amps === currentAmps && CHARGER_PRESETS[i].volts === currentVolts) {
              activeChIdx = i;
              break;
            }
          }
          chargerSelect.value = String(activeChIdx);

          updateSettingsChargerNote();
          updateSettingsEvThumbnail();
        });
      });

      updateSettingsChargerNote();
      updateSettingsEvThumbnail();
    }

    openBtn.addEventListener('click', () => { render(); overlay.classList.remove('hidden'); });
    closeBtn.addEventListener('click', () => overlay.classList.add('hidden'));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.classList.add('hidden'); });

    saveBtn.addEventListener('click', () => {
      const updated = {
        location: {
          city: document.getElementById('s-city').value,
          country: (load() || DEFAULTS).location.country,
          latitude: parseFloat(document.getElementById('s-lat').value) || null,
          longitude: parseFloat(document.getElementById('s-lon').value) || null
        },
        solar: {
          arrayKW: parseFloat(document.getElementById('s-array').value) || DEFAULTS.solar.arrayKW,
          orientation: document.getElementById('s-orientation').value,
          tilt: parseFloat(document.getElementById('s-tilt').value) || 0,
          batteryKWh: parseFloat(document.getElementById('s-battery').value) || null,
          maxInverterKW: (load() || DEFAULTS).solar.maxInverterKW
        },
        ev: {
          vehicleName: document.getElementById('s-vehicle').value,
          batteryKWh: parseFloat(document.getElementById('s-evbatt').value) || DEFAULTS.ev.batteryKWh,
          rangeKM: parseFloat(document.getElementById('s-range').value) || DEFAULTS.ev.rangeKM,
          maxCurrentA: parseFloat(document.getElementById('s-amps').value) || DEFAULTS.ev.maxCurrentA,
          voltage: parseFloat(document.getElementById('s-volts').value) || DEFAULTS.ev.voltage,
          efficiencyPct: parseFloat(document.getElementById('s-eff').value) || DEFAULTS.ev.efficiencyPct,
          dailyChargeTargetKWh: parseFloat(document.getElementById('s-target').value) || null
        },
        theme: (load() || DEFAULTS).theme,
        developerMode: document.getElementById('s-devmode').checked
      };
      save(updated);
      overlay.classList.add('hidden');
      onSave(updated);
    });

    resetBtn.addEventListener('click', () => {
      const isConfirming = resetBtn.getAttribute('data-confirming') === 'true';
      if (!isConfirming) {
        resetBtn.setAttribute('data-confirming', 'true');
        resetBtn.textContent = 'Are you sure? Click again to confirm reset';
        resetBtn.style.borderColor = 'var(--red, #ef4444)';
        resetBtn.style.color = 'var(--red, #ef4444)';
        setTimeout(() => {
          if (resetBtn.getAttribute('data-confirming') === 'true') {
            resetBtn.removeAttribute('data-confirming');
            resetBtn.textContent = 'Reset all data';
            resetBtn.style.borderColor = '';
            resetBtn.style.color = '';
          }
        }, 4000);
        return;
      }
      clear();
      overlay.classList.add('hidden');
      resetBtn.removeAttribute('data-confirming');
      resetBtn.textContent = 'Reset all data';
      resetBtn.style.borderColor = '';
      resetBtn.style.color = '';
      onReset();
    });
  }

  return { load, save, clear, isComplete, initWizard, initSettingsPanel, DEFAULTS };
})();

// ===========================================================
// script.js — app orchestrator & renderers
// ===========================================================
(() => {
  const REFRESH_MS = 10 * 60 * 1000;
  let refreshTimer = null;
  let tickerTimer = null;
  let chartInstance = null;
  let currentSettings = null;
  let lastFetchTime = 0;
  let cachedForecast = null;
  let cachedGroupedHours = null;
  let cachedSunMap = null;
  let selectedDate = null;

  let notificationHistory = [];
  try {
    notificationHistory = JSON.parse(localStorage.getItem('suncharge_notification_history')) || [];
  } catch (e) {
    notificationHistory = [];
  }

  let prevRecState = null;
  try {
    prevRecState = JSON.parse(localStorage.getItem('suncharge_prev_rec_state'));
  } catch (e) {}

  function updateLiveTicker(todayHours, bestWindow, settings) {
    if (tickerTimer) clearInterval(tickerTimer);

    function tick() {
      if (!lastFetchTime) return;
      const nowMs = Date.now();
      const elapsed = nowMs - lastFetchTime;
      const remainingMs = Math.max(0, REFRESH_MS - elapsed);
      const min = Math.floor(remainingMs / 60000);
      const sec = Math.floor((remainingMs % 60000) / 1000);
      const pad = (num) => String(num).padStart(2, '0');
      const timeStr = new Date(lastFetchTime).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      document.getElementById('last-updated').innerHTML = `
        <span class="update-item-wrapper">
          <span class="update-label-full">Updated ${timeStr}</span>
          <span class="update-label-short" title="Updated at ${timeStr}">
            <svg class="update-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/>
              <polyline points="21 3 21 8 16 8"/>
            </svg>
            <span>${timeStr}</span>
          </span>
        </span>
        <span class="update-sep">·</span>
        <span class="update-item-wrapper">
          <span class="next-label-full">Next in ${pad(min)}:${pad(sec)}</span>
          <span class="next-label-short" title="Next update in ${pad(min)}:${pad(sec)}">
            <svg class="update-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10"/>
              <polyline points="12 6 12 12 16 14"/>
            </svg>
            <span>${pad(min)}:${pad(sec)}</span>
          </span>
        </span>
      `;

      // Update the live notifications/alerts too!
      updateLiveAlerts(todayHours, bestWindow, settings);
    }

    tick();
    tickerTimer = setInterval(tick, 1000);
  }

  function updateLiveAlerts(todayHours, bestWindow, settings) {
    if (!todayHours || todayHours.length === 0) return;
    const nowMs = Date.now();

    // Find the hourly index that matches the current time closest.
    let currentHourIdx = 0;
    let minDiff = Infinity;
    for (let i = 0; i < todayHours.length; i++) {
      const hTime = new Date(todayHours[i].time).getTime();
      const diff = Math.abs(nowMs - hTime);
      if (diff < minDiff) {
        minDiff = diff;
        currentHourIdx = i;
      }
    }
    const currentHourEntry = todayHours[currentHourIdx];
    if (!currentHourEntry) return;

    const alerts = [];

    // 1. Rain Upcoming in 1 Hour
    const futureHours = todayHours.slice(currentHourIdx + 1, currentHourIdx + 3);
    const rainAhead = futureHours.find(h => h.precip >= 1.0);
    if (rainAhead && currentHourEntry.precip < 1.0) {
      alerts.push({
        title: "Rain expected soon",
        desc: `Rain expected around ${fmtTime(rainAhead.time)}. Solar will drop; charge now or pause soon.`,
        type: "warning",
        icon: "🌧️"
      });
    }

    // 2. Solar Charging Window starting in 1 hour
    if (bestWindow) {
      const windowStartMs = new Date(bestWindow.start).getTime();
      const timeToStartHrs = (windowStartMs - nowMs) / 3600000;
      if (timeToStartHrs > 0 && timeToStartHrs <= 1.0) {
        alerts.push({
          title: "Charging window starting soon",
          desc: `Optimal window opens in ${Math.round(timeToStartHrs * 60)} min at ${fmtTime(bestWindow.start)}.`,
          type: "info",
          icon: "⚡"
        });
      }

      // 3. Within Charging Window / Window Ending / Active Window
      const windowEndMs = new Date(bestWindow.end).getTime();
      if (nowMs >= windowStartMs && nowMs <= windowEndMs) {
        const timeToEndHrs = (windowEndMs - nowMs) / 3600000;
        if (timeToEndHrs > 0 && timeToEndHrs <= 1.0) {
          alerts.push({
            title: "Charging window ending soon",
            desc: `Optimal window ends in ${Math.round(timeToEndHrs * 60)} min. Rates will taper soon.`,
            type: "warning",
            icon: "⚠️"
          });
        } else {
          alerts.push({
            title: "Charging window open",
            desc: `Solar charging is optimal until ${fmtTime(bestWindow.end)}. Recommended: ${bestWindow.medianAmps}A.`,
            type: "success",
            icon: "🟢"
          });
        }
      }

      // 4. Charging Window Has Closed
      if (nowMs > windowEndMs) {
        const isCurrentlyDaylight = currentHourEntry.radiation > 10;
        if (isCurrentlyDaylight) {
          alerts.push({
            title: "Charging window closed",
            desc: `Optimal solar window ended at ${fmtTime(bestWindow.end)}. Charging rate restricted.`,
            type: "danger",
            icon: "🔴"
          });
        }
      }
    }

    // 5. Extreme Solar Surplus
    const maxChargerKW = (settings.ev.maxCurrentA * settings.ev.voltage) / 1000;
    if (currentHourEntry.kw >= maxChargerKW * 1.1) {
      alerts.push({
        title: "Extreme solar surplus",
        desc: `Solar output exceeds max charger draw. Great time to run other high-load appliances!`,
        type: "success",
        icon: "☀️"
      });
    }

    // 6. Overcast Skies
    if (currentHourEntry.radiation > 10 && currentHourEntry.cloud >= 80) {
      alerts.push({
        title: "Heavy overcast",
        desc: `Overcast skies limiting solar. Charging now will import from the grid.`,
        type: "info",
        icon: "☁️"
      });
    }

    // 7. Nighttime charging reminder
    const isCurrentlyDaylight = currentHourEntry.radiation > 10;
    if (!isCurrentlyDaylight) {
      alerts.push({
        title: "Solar unavailable",
        desc: "Recommendations resume at sunrise.",
        type: "info",
        icon: "🌙"
      });
    }

    // Render alerts
    const container = document.getElementById('alerts-card');
    const list = document.getElementById('alerts-list');
    if (alerts.length > 0) {
      list.innerHTML = alerts.map(a => `
        <div class="alert-item alert-item-${a.type}" role="listitem">
          <span class="alert-icon">${a.icon}</span>
          <div class="alert-content">
            <span class="alert-title">${a.title}</span>
            <span class="alert-desc">${a.desc}</span>
          </div>
        </div>
      `).join('');
      container.classList.remove('hidden');
    } else {
      container.classList.add('hidden');
    }
  }

  function applyTheme(theme) {
    const root = document.documentElement;
    let resolved = theme;
    if (theme === 'auto') {
      resolved = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    root.setAttribute('data-theme', resolved);
  }

  function initThemeToggle() {
    document.getElementById('theme-toggle').addEventListener('click', () => {
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      const next = isDark ? 'light' : 'dark';
      applyTheme(next);
      const s = Settings.load();
      if (s) { s.theme = next; Settings.save(s); }
    });
  }

  function fmtTime(iso) {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function fmtHour(iso) {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric' });
  }
  function fmtDay(iso) {
    return new Date(iso).toLocaleDateString([], { weekday: 'long' });
  }
  function dateKey(iso) {
    return iso.slice(0, 10);
  }
  function groupByDate(hourly) {
    const map = {};
    hourly.forEach(h => {
      const k = dateKey(h.time);
      (map[k] = map[k] || []).push(h);
    });
    return map;
  }
  function showBanner(text) {
    const el = document.getElementById('banner');
    if (!text) { el.classList.add('hidden'); return; }
    el.textContent = text;
    el.classList.remove('hidden');
  }

  async function loadAndRender(settings, isRefresh = false) {
    currentSettings = settings;
    const { latitude, longitude } = settings.location;
    let data;
    try {
      data = await Weather.fetchForecast(latitude, longitude);
      lastFetchTime = Date.now();
    } catch (err) {
      showBanner('Could not reach the weather service. Will retry automatically.');
      console.error(err);
      return;
    }

    const hourlySeries = SolarEstimator.buildHourlySeries(data.hourly, settings.solar, latitude);

    const sunMap = {};
    data.daily.time.forEach((d, i) => {
      sunMap[d] = { sunrise: data.daily.sunrise[i], sunset: data.daily.sunset[i] };
    });
    function isDaylight(iso) {
      const k = dateKey(iso);
      const sun = sunMap[k];
      if (!sun) return false;
      const t = new Date(iso).getTime();
      return t >= new Date(sun.sunrise).getTime() && t <= new Date(sun.sunset).getTime();
    }

    const annotated = RecommendationEngine.annotateHours(hourlySeries, settings.ev, isDaylight);
    const grouped = groupByDate(annotated);
    
    cachedForecast = data;
    cachedGroupedHours = grouped;
    cachedSunMap = sunMap;

    const todayKey = data.daily.time[0];
    if (!selectedDate || !grouped[selectedDate]) {
      selectedDate = todayKey;
    }

    displayDay(selectedDate);

    if (isRefresh) {
      const newLog = {
        id: 'notif_' + Date.now(),
        time: new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
        title: "🔄 Forecast Refreshed",
        body: "Weather conditions and solar charging recommendations updated successfully.",
        type: "refresh"
      };

      notificationHistory.unshift(newLog);
      if (notificationHistory.length > 50) notificationHistory.pop();
      localStorage.setItem('suncharge_notification_history', JSON.stringify(notificationHistory));

      showNotificationToast(newLog.title, newLog.body);

      // Re-render the smart advisor log feed if it is currently displayed
      const logContainer = document.getElementById('advisor-logs-list');
      if (logContainer) {
        renderAdvisorLogsList(logContainer);
      }
    }
  }

  function displayDay(dateStr) {
    selectedDate = dateStr;
    const hours = cachedGroupedHours[dateStr] || [];
    const sun = cachedSunMap[dateStr];
    const daylightHrs = sun ? (new Date(sun.sunset).getTime() - new Date(sun.sunrise).getTime()) / 3600000 : 10;

    const dayKWh = SolarEstimator.totalKWh(hours);
    const dayRating = RecommendationEngine.rateDay(dayKWh, currentSettings.solar.arrayKW, daylightHrs);
    const bestWindow = RecommendationEngine.findBestWindow(hours);
    const explanation = RecommendationEngine.explainDay(dayRating, hours, bestWindow);

    // Update Arc heading title
    const dateIdx = cachedForecast.daily.time.indexOf(dateStr);
    const dayName = dateIdx === 0 ? "Today" : fmtDay(dateStr);
    const arcTitleEl = document.getElementById('arc-title');
    if (arcTitleEl) {
      arcTitleEl.textContent = `${dayName}'s Solar Potential`;
    }

    renderRecommendation(dayRating, explanation, bestWindow, currentSettings, hours);
    renderCurrentWeather(cachedForecast, dateStr, sun);
    renderChart(hours, bestWindow, currentSettings.solar.arrayKW);
    renderWindowCard(bestWindow, currentSettings.ev, dayKWh);
    renderDailyGrid(cachedForecast, cachedGroupedHours, cachedSunMap, currentSettings);

    updateLiveTicker(hours, bestWindow, currentSettings);

    // Calculate the current active hour entry to feed advisor and notifications
    let currentHourEntry = null;
    if (hours && hours.length > 0) {
      const nowMs = Date.now();
      let currentHourIdx = 0;
      let minDiff = Infinity;
      for (let i = 0; i < hours.length; i++) {
        const hTime = new Date(hours[i].time).getTime();
        const diff = Math.abs(nowMs - hTime);
        if (diff < minDiff) {
          minDiff = diff;
          currentHourIdx = i;
        }
      }
      currentHourEntry = hours[currentHourIdx];
    }

    // Smart notification check
    if (currentHourEntry && dateIdx === 0) {
      checkAndNotifySignificantChanges(currentHourEntry, dayRating, bestWindow, currentSettings);
    }

    // Render smart advisor card and hourly recommended timeline
    renderSmartAdvisor(currentHourEntry, dayRating, bestWindow, currentSettings, hours);
    renderRecommendationTimeline(hours);

    maybeNotify(dayRating, hours);
  }

  function maybeNotify(dayRating, todayHours) {
    const rainSoon = todayHours.find(h => h.precip >= RecommendationEngine.HEAVY_RAIN_MM && new Date(h.time) > new Date());
    if (rainSoon) {
      showBanner(`Heads up: heavy rain expected around ${fmtTime(rainSoon.time)}.`);
    } else if (dayRating.rating === 'excellent') {
      showBanner('Excellent day for solar charging.');
    } else if (dayRating.rating === 'none') {
      showBanner('Estimated solar production today is low — consider the grid or waiting.');
    } else {
      showBanner(null);
    }
  }

  // ---------- SMART ADVISOR AND TOAST NOTIFICATION ENGINE ----------

  function showNotificationToast(title, body) {
    let container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }

    let accentColor = 'var(--blue)';
    let icon = '🔔';
    if (title.includes('☀️') || title.includes('🌞') || title.includes('Better') || title.includes('Excellent')) {
      accentColor = 'var(--green)';
      icon = '☀️';
    } else if (title.includes('🌧️') || title.includes('Heavy') || title.includes('decreased') || title.includes('☁️')) {
      accentColor = 'var(--orange)';
      icon = '🌧️';
    } else if (title.includes('⚡') || title.includes('insufficient') || title.includes('Pause')) {
      accentColor = 'var(--red)';
      icon = '⚡';
    } else if (title.includes('🔄') || title.includes('Refreshed')) {
      accentColor = 'var(--blue)';
      icon = '🔄';
    }

    const toast = document.createElement('div');
    toast.className = 'notification-toast';
    toast.innerHTML = `
      <div class="toast-icon-wrap" style="background: ${accentColor}1A; color: ${accentColor}; width: 36px; height: 36px; display: flex; align-items: center; justify-content: center; border-radius: var(--radius-sm); font-size: 18px; font-weight: bold; flex-shrink: 0;">
        ${icon}
      </div>
      <div class="toast-main" style="display: flex; flex-direction: column; gap: 4px; flex-grow: 1;">
        <div class="toast-title" style="font-weight: 700; color: var(--text); font-size: 13px;">${title}</div>
        <div class="toast-body" style="color: var(--text-dim); font-size: 12px; line-height: 1.4;">${body}</div>
      </div>
      <button class="toast-close" style="background: none; border: none; color: var(--text-faint); cursor: pointer; font-size: 16px; padding: 0 4px; font-weight: bold;">×</button>
    `;

    toast.querySelector('.toast-close').addEventListener('click', () => {
      toast.classList.add('toast-fade-out');
      setTimeout(() => { toast.remove(); }, 400);
    });

    container.appendChild(toast);

    // Chime sound synthesizer
    try {
      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.type = 'sine';
      osc.frequency.setValueAtTime(523.25, audioCtx.currentTime); // C5
      gain.gain.setValueAtTime(0.08, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.35);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.4);

      setTimeout(() => {
        const osc2 = audioCtx.createOscillator();
        const gain2 = audioCtx.createGain();
        osc2.connect(gain2);
        gain2.connect(audioCtx.destination);
        osc2.type = 'sine';
        osc2.frequency.setValueAtTime(659.25, audioCtx.currentTime); // E5
        gain2.gain.setValueAtTime(0.08, audioCtx.currentTime);
        gain2.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.35);
        osc2.start();
        osc2.stop(audioCtx.currentTime + 0.4);
      }, 120);
    } catch (e) {}

    // HTML5 native notification
    if ("Notification" in window && Notification.permission === "granted") {
      try {
        new Notification(title, { body: body });
      } catch (e) {}
    }

    setTimeout(() => {
      if (toast.parentNode) {
        toast.classList.add('toast-fade-out');
        setTimeout(() => { if (toast.parentNode) toast.remove(); }, 400);
      }
    }, 7000);
  }

  function checkAndNotifySignificantChanges(currentHourEntry, dayRating, bestWindow, settings) {
    if (!currentHourEntry) return;

    const currentAmps = currentHourEntry.amps;
    const currentRating = dayRating ? dayRating.rating : 'none';
    const currentWindowStart = bestWindow ? bestWindow.start : '';
    const currentWindowEnd = bestWindow ? bestWindow.end : '';
    const now = Date.now();

    if (!prevRecState) {
      prevRecState = {
        amps: currentAmps,
        rating: currentRating,
        windowStart: currentWindowStart,
        windowEnd: currentWindowEnd,
        precip: currentHourEntry.precip || 0,
        lastNotificationTime: now - (25 * 60 * 1000)
      };
      localStorage.setItem('suncharge_prev_rec_state', JSON.stringify(prevRecState));
      return;
    }

    const ampDiff = Math.abs(currentAmps - prevRecState.amps);
    const hasAmpChange = ampDiff >= 2;
    const hasRatingChange = currentRating !== prevRecState.rating;
    const hasWindowChange = currentWindowStart !== prevRecState.windowStart || currentWindowEnd !== prevRecState.windowEnd;

    const wasHeavyRain = prevRecState.precip >= 4.0;
    const isHeavyRain = currentHourEntry.precip >= 4.0;
    const hasRainChange = wasHeavyRain !== isHeavyRain;

    let shouldTrigger = false;
    let title = '';
    let body = '';

    const elapsedMinutes = (now - prevRecState.lastNotificationTime) / 60000;
    const isCooldownActive = elapsedMinutes < 30;

    const isDramaticChange = (ampDiff >= 6) ||
                             (prevRecState.rating !== 'none' && currentRating === 'none') ||
                             (prevRecState.rating === 'none' && (currentRating === 'excellent' || currentRating === 'good')) ||
                             (!wasHeavyRain && isHeavyRain);

    if (hasAmpChange || hasRatingChange || hasWindowChange || hasRainChange) {
      if (!isCooldownActive || isDramaticChange) {
        shouldTrigger = true;
      }
    }

    if (shouldTrigger) {
      if (isHeavyRain) {
        title = "🌧️ Heavy cloud cover detected";
        body = `Charging is likely to import significant energy from the grid. Consider postponing charging until solar conditions improve.`;
      } else if (currentAmps === 0) {
        title = "⚡ Charging Pause Recommendation";
        body = `Solar production is currently insufficient. If your schedule allows, consider pausing charging and resuming during the next high-production period.`;
      } else if (currentAmps > prevRecState.amps) {
        title = "☀️ Solar Improved";
        body = `Better solar conditions detected. Increase your charging current to **${currentAmps} Amps** to take advantage of additional solar generation.`;
      } else if (currentAmps < prevRecState.amps) {
        title = "☁️ Cloud Cover Increased";
        body = `Solar production has decreased. Reduce your charging current to **${currentAmps} Amps** to minimize grid import.`;
      } else if (currentRating === 'excellent') {
        title = "🌞 Excellent Charging Window";
        body = `Excellent solar conditions expected. Charging between **${fmtTime(currentWindowStart)} and ${fmtTime(currentWindowEnd)}** at **${currentAmps} Amps** is recommended.`;
      } else {
        title = "⚡ Recommendation Adjusted";
        body = `Recommended current is now **${currentAmps} Amps** based on updated weather forecasts.`;
      }

      const newLog = {
        id: 'notif_' + Date.now(),
        time: new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
        title: title,
        body: body,
        type: currentAmps > prevRecState.amps ? 'improved' : (currentAmps === 0 ? 'pause' : 'adjusted')
      };

      notificationHistory.unshift(newLog);
      if (notificationHistory.length > 50) notificationHistory.pop();
      localStorage.setItem('suncharge_notification_history', JSON.stringify(notificationHistory));

      showNotificationToast(title.replace(/\*\*/g, ''), body.replace(/\*\*/g, ''));

      prevRecState = {
        amps: currentAmps,
        rating: currentRating,
        windowStart: currentWindowStart,
        windowEnd: currentWindowEnd,
        precip: currentHourEntry.precip || 0,
        lastNotificationTime: now
      };
      localStorage.setItem('suncharge_prev_rec_state', JSON.stringify(prevRecState));
    }
  }

  function simulateScenario(scenarioType, settings) {
    let title = '';
    let body = '';
    let logType = 'adjusted';

    switch (scenarioType) {
      case 'solar_improved':
        title = "☀️ Solar Improved";
        body = "Better solar conditions detected. Increase your charging current to **12 Amps** to take advantage of additional solar generation.";
        logType = 'improved';
        break;
      case 'cloud_increased':
        title = "☁️ Cloud Cover Increased";
        body = "Solar production has decreased. Reduce your charging current to **8 Amps** to minimize grid import.";
        logType = 'cloud';
        break;
      case 'excellent_window':
        title = "🌞 Excellent Charging Window";
        body = "Excellent solar conditions expected. Charging between **10:30 AM and 2:30 PM** at **16 Amps** is recommended.";
        logType = 'window';
        break;
      case 'heavy_clouds':
        title = "🌧️ Heavy Cloud Cover";
        body = "Heavy cloud cover detected. Charging is likely to import significant energy from the grid. Consider postponing charging until solar conditions improve.";
        logType = 'rain';
        break;
      case 'insufficient_solar':
        title = "⚡ Charging Pause Recommendation";
        body = "Solar production is currently insufficient. If your schedule allows, consider pausing charging and resuming during the next high-production period.";
        logType = 'pause';
        break;
    }

    const newLog = {
      id: 'notif_' + Date.now(),
      time: new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      title: title,
      body: body,
      type: logType
    };

    notificationHistory.unshift(newLog);
    if (notificationHistory.length > 50) notificationHistory.pop();
    localStorage.setItem('suncharge_notification_history', JSON.stringify(notificationHistory));

    showNotificationToast(title.replace(/\*\*/g, ''), body.replace(/\*\*/g, ''));

    const logContainer = document.getElementById('advisor-logs-list');
    if (logContainer) {
      renderAdvisorLogsList(logContainer);
    }
  }

  function renderAdvisorLogsList(container) {
    if (notificationHistory.length === 0) {
      container.innerHTML = `<div style="text-align: center; color: var(--text-faint); padding: 25px 0; font-style: italic; font-size: 11.5px;">No notifications triggered yet. Trigger a scenario above to test alerts!</div>`;
      return;
    }
    container.innerHTML = notificationHistory.map(log => {
      let accent = 'var(--text-faint)';
      if (log.type === 'improved' || log.type === 'window') accent = 'var(--green)';
      else if (log.type === 'cloud' || log.type === 'rain') accent = 'var(--orange)';
      else if (log.type === 'pause') accent = 'var(--red)';
      else if (log.type === 'refresh') accent = 'var(--blue)';

      return `
        <div style="border-bottom: 1px solid var(--card-border); padding-bottom: 8px; margin-bottom: 8px; line-height: 1.4;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 2px;">
            <span style="font-weight: 700; color: ${accent}; font-size: 11.5px;">${log.title}</span>
            <span style="color: var(--text-faint); font-size: 10px;">${log.time}</span>
          </div>
          <div style="color: var(--text-dim); font-size: 11px;">${log.body}</div>
        </div>
      `;
    }).join('');
  }

  function renderSmartAdvisor(currentHourEntry, dayRating, bestWindow, settings, hours) {
    const el = document.getElementById('smart-advisor-card');
    if (!el) return;

    if (!currentHourEntry) {
      el.innerHTML = `<div class="empty-state">No active forecast hour matches today's time.</div>`;
      return;
    }

    const currentAmps = currentHourEntry.amps;
    const weatherCode = currentHourEntry.weatherCode;
    const weatherInfo = Weather.describeWeatherCode(weatherCode);
    const weatherLabel = weatherInfo ? `${weatherInfo.icon} ${weatherInfo.label}` : '☀️ Clear sky';
    const solarKW = currentHourEntry.kw;

    const currentDemandKW = (currentAmps * settings.ev.voltage) / 1000;
    const gridImportKW = Math.max(0, currentDemandKW - solarKW);
    const expectedGridImportKWh = gridImportKW * 1.0;

    let confidenceLabel = '0%';
    let confidenceColor = 'var(--text-faint)';
    if (currentAmps === 0) {
      if (solarKW <= 0.1) {
        confidenceLabel = '0% (Night)';
      } else {
        confidenceLabel = '20% (Low Solar)';
        confidenceColor = 'var(--red)';
      }
    } else {
      if (solarKW >= currentDemandKW) {
        confidenceLabel = '95% (Peak)';
        confidenceColor = 'var(--green)';
      } else {
        const pct = Math.round((solarKW / currentDemandKW) * 100);
        confidenceLabel = `${Math.max(30, pct)}%`;
        confidenceColor = pct >= 75 ? 'var(--green)' : 'var(--orange)';
      }
    }

    let reasonText = '';
    if (currentHourEntry.precip >= 4) {
      reasonText = `🌧️ Heavy rain expected (${currentHourEntry.precip.toFixed(1)} mm). Solar is limited; postpone charging to avoid grid imports.`;
    } else if (currentHourEntry.precip > 0) {
      reasonText = `🌧️ Light rain expected (${currentHourEntry.precip.toFixed(1)} mm). Lower solar output; minimal grid imports may occur.`;
    } else if (currentHourEntry.cloud >= 80) {
      reasonText = `☁️ Overcast skies limiting solar. Lower charge current or wait for clearer skies.`;
    } else if (currentAmps === settings.ev.maxCurrentA) {
      reasonText = `☀️ Bright skies! Solar fully covers charger. Charge at peak rate of ${currentAmps} Amps.`;
    } else if (currentAmps > 0) {
      reasonText = `⛅ Stable solar output with partial clouds (${currentHourEntry.cloud}%). Charge at moderate ${currentAmps} Amps.`;
    } else if (solarKW > 0) {
      reasonText = `⚠️ Solar output too low. Pause charging to avoid importing grid power.`;
    } else {
      reasonText = `🌙 Solar unavailable. Charging now imports 100% grid power. Recommendations resume at sunrise.`;
    }

    el.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--card-border); padding-bottom: 12px; margin-bottom: 12px; flex-wrap: wrap; gap: 8px;">
        <div style="display: flex; align-items: center; gap: 8px;">
          <span style="font-size: 18px;">🧠</span>
          <h3 class="card-title">Smart Charging Advisor</h3>
        </div>
        <div id="notifications-permission-pill" style="font-size: 11px; font-weight: 600; cursor: pointer; background: var(--bg); border: 1px solid var(--card-border); padding: 4px 10px; border-radius: 20px; color: var(--text-dim); transition: all 0.2s ease; white-space: nowrap;">
          🔔 Enable Push
        </div>
      </div>

      <!-- Iframe sandbox permission notification notice -->
      <div id="sandbox-notification-warning" style="display: none; background: rgba(235, 140, 0, 0.08); border: 1px dashed var(--orange, #eb8c00); padding: 10px; border-radius: var(--radius-sm); font-size: 11.5px; line-height: 1.45; color: var(--text-dim); margin-bottom: 12px; box-sizing: border-box; width: 100%;">
        ⚠️ <strong>Notice:</strong> Browser push alerts are blocked by the preview's sandboxed iframe security policies. Open the app in a new tab to grant full permission, or test with the Simulator Console below!
      </div>

      <div class="advisor-grid" style="box-sizing: border-box; width: 100%;${settings.developerMode ? '' : ' grid-template-columns: 1fr;'}">
        <!-- Live Insights -->
        <div style="display: flex; flex-direction: column; gap: 12px; min-width: 0; box-sizing: border-box; width: 100%;">
          <div class="advisor-metric-grid" style="width: 100%; box-sizing: border-box;">
            <div class="advisor-metric-card">
              <span class="advisor-metric-title">Recommended Rate</span>
              <span class="advisor-metric-value" style="color: var(--green);">${currentAmps > 0 ? `${currentAmps} Amps` : 'Pause/Standby'}</span>
            </div>
            <div class="advisor-metric-card">
              <span class="advisor-metric-title">Confidence</span>
              <span class="advisor-metric-value" style="color: ${confidenceColor};">${confidenceLabel}</span>
            </div>
            <div class="advisor-metric-card">
              <span class="advisor-metric-title">Expected Grid Import</span>
              <span class="advisor-metric-value" style="color: var(--text-dim);">${expectedGridImportKWh.toFixed(1)} kWh</span>
            </div>
            <div class="advisor-metric-card">
              <span class="advisor-metric-title">Weather Quality</span>
              <span class="advisor-metric-value" style="color: var(--text-dim);" title="${weatherLabel}">${weatherLabel}</span>
            </div>
          </div>
          
          <div style="background: var(--bg); border: 1px solid var(--card-border); border-radius: var(--radius-md); padding: 12px; line-height: 1.45; box-sizing: border-box; width: 100%;">
            <div style="font-size: 10px; font-weight: 700; text-transform: uppercase; color: var(--text-faint); margin-bottom: 4px;">Advisor Reason</div>
            <p style="font-size: 12.5px; color: var(--text); margin: 0; font-weight: 500;">${reasonText}</p>
          </div>
        </div>

        ${settings.developerMode ? `
        <!-- Simulator Console -->
        <div style="display: flex; flex-direction: column; gap: 10px; background: var(--bg-elevated); border: 1px solid var(--card-border); border-radius: var(--radius-md); padding: 12px; min-width: 0; box-sizing: border-box; width: 100%;">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-faint); letter-spacing: 0.03em;">Alert Simulator Console</div>
          
          <div style="display: flex; gap: 8px; flex-wrap: wrap; width: 100%; box-sizing: border-box;">
            <select id="simulator-scenario-select" style="flex: 1 1 180px; min-width: 0; font-size: 12px; padding: 5px 8px; border-radius: var(--radius-sm); border: 1px solid var(--card-border); background: var(--bg); color: var(--text); outline: none; height: 32px; box-sizing: border-box;">
              <option value="excellent_window">🌞 Excellent Window (16 Amps)</option>
              <option value="solar_improved">☀️ Solar Improved (12 Amps)</option>
              <option value="cloud_increased">☁️ Cloud Cover Increased (8 Amps)</option>
              <option value="heavy_clouds">🌧️ Heavy Cloud / Rain Warning</option>
              <option value="insufficient_solar">⚡ Insufficient Solar (Pause charging)</option>
            </select>
            <button id="simulator-trigger-btn" class="btn primary" style="flex: 1 0 auto; font-size: 11.5px; padding: 5px 12px; border-radius: var(--radius-sm); font-weight: 600; cursor: pointer; white-space: nowrap; height: 32px; box-sizing: border-box;">Simulate</button>
          </div>

          <div style="font-size: 10px; font-weight: 700; text-transform: uppercase; color: var(--text-faint); margin-top: 2px; display: flex; justify-content: space-between; align-items: center; width: 100%;">
            <span>Notification Feed Log</span>
            <span id="clear-notif-logs" style="cursor: pointer; text-transform: none; font-weight: 600; color: var(--red); font-size: 10px;">Clear Feed</span>
          </div>
          <div class="advisor-simulator-logs" id="advisor-logs-list" style="width: 100%; box-sizing: border-box;"></div>
        </div>
        ` : ''}
      </div>
    `;

    const permPill = document.getElementById('notifications-permission-pill');
    const warningBox = document.getElementById('sandbox-notification-warning');

    if ("Notification" in window) {
      if (Notification.permission === "granted") {
        permPill.textContent = "🔔 Enabled";
        permPill.style.background = "var(--green-soft)";
        permPill.style.color = "var(--green)";
        permPill.style.borderColor = "transparent";
        warningBox.style.display = "none";
      } else if (Notification.permission === "denied") {
        permPill.textContent = "🔕 Sandbox Blocked";
        permPill.style.color = "var(--orange)";
        permPill.style.borderColor = "var(--orange)";
        warningBox.style.display = "block";
      }
      permPill.addEventListener('click', async () => {
        if (Notification.permission === "default") {
          try {
            const res = await Notification.requestPermission();
            if (res === "granted") {
              permPill.textContent = "🔔 Enabled";
              permPill.style.background = "var(--green-soft)";
              permPill.style.color = "var(--green)";
              permPill.style.borderColor = "transparent";
              warningBox.style.display = "none";
              showNotificationToast("Notifications Enabled", "You will now receive smart system alerts.");
            } else {
              permPill.textContent = "🔕 Sandbox Blocked";
              permPill.style.color = "var(--orange)";
              permPill.style.borderColor = "var(--orange)";
              warningBox.style.display = "block";
            }
          } catch (e) {
            permPill.textContent = "🔕 Sandbox Blocked";
            warningBox.style.display = "block";
          }
        }
      });
    } else {
      permPill.style.display = 'none';
    }

    if (settings.developerMode) {
      document.getElementById('simulator-trigger-btn').addEventListener('click', () => {
        const scenario = document.getElementById('simulator-scenario-select').value;
        simulateScenario(scenario, settings);
      });

      document.getElementById('clear-notif-logs').addEventListener('click', () => {
        notificationHistory = [];
        localStorage.setItem('suncharge_notification_history', JSON.stringify([]));
        renderAdvisorLogsList(document.getElementById('advisor-logs-list'));
      });

      renderAdvisorLogsList(document.getElementById('advisor-logs-list'));
    }
  }

  function renderRecommendationTimeline(hours) {
    const el = document.getElementById('timeline-card');
    if (!el) return;

    if (!hours || hours.length === 0) {
      el.innerHTML = `<div class="empty-state">No timeline loaded.</div>`;
      return;
    }

    const now = Date.now();
    el.innerHTML = `
      <div style="display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; box-sizing: border-box; width: 100%;">
        <h3 class="card-title">Hourly Forecast & Charging Timeline</h3>
        <p style="font-size: 12px; color: var(--text-dim); margin: 0;">View weather conditions, estimated solar, and optimal charging current hour-by-hour.</p>
      </div>

      <div class="timeline-scroll-container" style="box-sizing: border-box; width: 100%;">
        ${hours.map(h => {
          const hTime = new Date(h.time);
          const isCurrent = Math.abs(now - hTime.getTime()) < 1800000;
          const activeClass = isCurrent ? 'active' : '';

          let badgeClass = 'timeline-amp-night';
          let displayText = '0 A';
          if (h.tier === 'night') {
            badgeClass = 'timeline-amp-night';
            displayText = '0 A';
          } else if (h.tier === 'delay' || h.precip >= 4.0) {
            badgeClass = 'timeline-amp-delay';
            displayText = 'No';
          } else if (h.amps > 0) {
            if (h.tier === 'excellent') badgeClass = 'timeline-amp-excellent';
            else if (h.tier === 'good') badgeClass = 'timeline-amp-good';
            else if (h.tier === 'fair') badgeClass = 'timeline-amp-fair';
            displayText = `${h.amps} A`;
          } else {
            badgeClass = 'timeline-amp-poor';
            displayText = '0 A';
          }

          const formattedHourLabel = hTime.toLocaleTimeString([], { hour: 'numeric', hour12: true }).replace(' ', '');
          const icon = Weather.describeWeatherCode(h.weatherCode);

          let statusLabel = 'Clear';
          if (h.tier === 'night') {
            statusLabel = 'Night';
          } else if (h.tier === 'delay' || h.precip >= 4.0) {
            statusLabel = 'Heavy Rain';
          } else if (h.precip > 0) {
            statusLabel = 'Rain';
          } else if (h.tier === 'poor') {
            statusLabel = 'Low Solar';
          } else if (h.tier === 'fair') {
            statusLabel = 'Partial';
          } else if (h.tier === 'good') {
            statusLabel = 'Good Solar';
          } else if (h.tier === 'excellent') {
            statusLabel = 'Peak Solar';
          }

          return `
            <div class="timeline-hour-col ${activeClass}" style="min-width: 105px; padding: 12px 8px; flex-shrink: 0; display: flex; flex-direction: column; align-items: center; gap: 8px; box-sizing: border-box;">
              <span class="timeline-hour-lbl" style="font-weight: 700; font-size: 11.5px; color: var(--text);">${formattedHourLabel}</span>
              
              <!-- Unified Weather & Status -->
              <div style="display: flex; align-items: center; gap: 3px; font-size: 11px; color: var(--text-dim); margin-top: -2px;">
                <span>${icon.icon}</span>
                <span style="font-size: 9.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.02em; max-width: 65px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${statusLabel}">${statusLabel}</span>
              </div>

              <!-- Optimal Rate Badge -->
              <div class="timeline-amp-badge ${badgeClass}" style="font-size: 11px; font-weight: 700; padding: 3px 6px; border-radius: var(--radius-sm); text-align: center; width: 100%; box-sizing: border-box;">
                ${displayText}
              </div>

              <!-- Solar & Rain/Cloud Details -->
              <div style="display: flex; flex-direction: column; gap: 1px; align-items: center;">
                <span class="timeline-solar-lbl" style="font-weight: 700; color: var(--green); font-size: 11px;">${h.kw.toFixed(1)} kW</span>
                ${h.precip > 0 ? `<span class="timeline-solar-lbl" style="color: var(--blue); font-size: 9px; font-weight: 500;">🌧️ ${h.precip.toFixed(1)}mm</span>` : `<span class="timeline-solar-lbl" style="color: var(--text-faint); font-size: 9px; font-weight: 500;">☁️ ${Math.round(h.cloud)}% Cloud</span>`}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  function statusMeta(rating) {
    const map = {
      excellent: { label: 'Excellent Day', cls: 'status-excellent' },
      good:      { label: 'Good Day',      cls: 'status-good' },
      fair:      { label: 'Fair Day',      cls: 'status-fair' },
      poor:      { label: 'Poor Day',      cls: 'status-poor' },
      none:      { label: 'Not Recommended', cls: 'status-none' }
    };
    return map[rating.rating] || { label: 'Unknown Day', cls: 'status-poor' };
  }

  function renderRecommendation(dayRating, explanation, bestWindow, settings, hours) {
    const card = document.getElementById('recommendation-card');
    const meta = statusMeta(dayRating);
    card.className = `card hero-card ${meta.cls}`;

    const starMap = {
      excellent: '★★★★★ Excellent Day',
      good:      '★★★★☆ Very Good Day',
      fair:      '★★★☆☆ Good Day',
      poor:      '★★☆☆☆ Fair Day',
      none:      '★☆☆☆☆ Poor Solar Day'
    };
    const starStr = starMap[dayRating.rating] || '★★★☆☆';

    let actionLabel = 'Delay Charging';
    let actionClass = 'none';
    let actionIcon = '🔴';
    let tierExplanation = 'Storms, heavy overcast, or night. Skip non-essential charging — wait for better conditions or cheap off-peak rates.';

    const now = new Date();
    const dateIdx = cachedForecast ? cachedForecast.daily.time.indexOf(selectedDate) : 0;
    const isToday = (dateIdx === 0);
    const winStart = bestWindow ? new Date(bestWindow.start) : null;
    let winEnd = bestWindow ? new Date(bestWindow.end) : null;
    if (winEnd) {
      // Add 1 hour to represent the full duration of the final slot
      winEnd = new Date(winEnd.getTime() + 60 * 60 * 1000);
    }

    if (isToday) {
      if (bestWindow && winStart && winEnd) {
        if (now < winStart) {
          actionLabel = 'Wait Until ' + fmtHour(bestWindow.start);
          actionClass = 'fair';
          actionIcon = '🟡';
          tierExplanation = `Solar peak is coming. Wait until ${fmtTime(bestWindow.start)} to charge with maximum solar efficiency.`;
        } else if (now >= winStart && now <= winEnd) {
          if (dayRating.rating === 'excellent' || dayRating.rating === 'good') {
            actionLabel = 'Charge Now';
            actionClass = 'excellent';
            actionIcon = '🟢';
            tierExplanation = 'Solar output is currently high and covers your charger\'s needs. Plug in and charge now!';
          } else {
            actionLabel = 'Charge With Caution';
            actionClass = 'fair';
            actionIcon = '🟠';
            tierExplanation = 'Solar output is moderate or cloudy. Plug in, but throttle your current to avoid grid import.';
          }
        } else {
          actionLabel = 'Delay Charging';
          actionClass = 'none';
          actionIcon = '🔴';
          tierExplanation = 'The solar charging window for today has ended. Delay non-essential charging until tomorrow.';
        }
      } else {
        actionLabel = 'Delay Charging';
        actionClass = 'none';
        actionIcon = '🔴';
        tierExplanation = 'Rain, overcast clouds, or limited solar today. Recommend postponing charging if possible.';
      }
    } else {
      // Future Day
      if (dayRating.rating === 'excellent' || dayRating.rating === 'good') {
        actionLabel = 'Excellent Solar Window';
        actionClass = 'excellent';
        actionIcon = '🟢';
        tierExplanation = 'An excellent solar window is expected. Perfect day for high-speed clean charging.';
      } else if (dayRating.rating === 'fair') {
        actionLabel = 'Charge With Caution';
        actionClass = 'fair';
        actionIcon = '🟠';
        tierExplanation = 'Moderate or partly cloudy conditions expected. Good to charge but monitor panel output.';
      } else {
        actionLabel = 'Delay Charging';
        actionClass = 'none';
        actionIcon = '🔴';
        tierExplanation = 'Heavy cloud cover or storms expected. Better to hold off charging or use off-peak grid rates.';
      }
    }

    let chargingConfidence = 0;
    let expectedGridImportKWh = 0;
    if (bestWindow && bestWindow.hours && bestWindow.hours.length > 0) {
      let totalDrawWH = 0;
      let totalSolarWH = 0;
      bestWindow.hours.forEach(h => {
        const drawW = (settings.ev.voltage * h.amps);
        const solarW = h.kw * 1000;
        totalDrawWH += drawW;
        totalSolarWH += Math.min(solarW, drawW);
      });
      if (totalDrawWH > 0) {
        chargingConfidence = Math.round((totalSolarWH / totalDrawWH) * 100);
      }
      expectedGridImportKWh = Math.max(0, (totalDrawWH - totalSolarWH) / 1000);
    }

    const timeString = bestWindow 
      ? `${fmtTime(bestWindow.start)} – ${fmtTime(bestWindow.end)}` 
      : 'No solar window';

    const currentString = bestWindow 
      ? `${bestWindow.medianAmps} A` 
      : '0 A (Standby)';

    const confidenceString = bestWindow 
      ? `${chargingConfidence}%` 
      : '0%';

    const gridString = bestWindow 
      ? `≈${expectedGridImportKWh.toFixed(1)} kWh` 
      : '—';

    const dayLabel = dateIdx === 0 ? "Today" : `${fmtDay(selectedDate)}`;

    card.innerHTML = `
      <div class="recommendation-container">
        <!-- Left Column: Primary Recommendation Banner -->
        <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; background: var(--bg-elevated); border: 1px solid var(--card-border); border-radius: var(--radius-lg); padding: 24px 16px; gap: 14px; box-sizing: border-box; width: 100%; height: 100%;">
          <div style="font-size: 11px; font-weight: 800; text-transform: uppercase; color: var(--text-faint); letter-spacing: 0.12em; display: flex; align-items: center; gap: 6px;">
            <span style="display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: ${actionClass === 'excellent' ? 'var(--green)' : actionClass === 'fair' ? 'var(--orange)' : actionClass === 'poor' ? 'var(--orange)' : 'var(--red)'}; box-shadow: 0 0 10px ${actionClass === 'excellent' ? 'var(--green-soft)' : actionClass === 'fair' ? 'var(--orange-soft)' : actionClass === 'poor' ? 'var(--orange-soft)' : 'var(--red-soft)'};"></span>
            ${dayLabel.toUpperCase()}
          </div>

          <div class="hero-action-headline" style="font-size: 24px; font-weight: 900; text-transform: uppercase; letter-spacing: -0.02em; color: ${actionClass === 'excellent' ? 'var(--green)' : actionClass === 'fair' ? 'var(--orange)' : actionClass === 'poor' ? 'var(--orange)' : 'var(--red)'}; display: flex; align-items: center; gap: 8px; line-height: 1.1;">
            <span>${actionIcon}</span>
            <span>${actionLabel}</span>
          </div>

          <div style="display: flex; flex-direction: column; gap: 4px; align-items: center; width: 100%;">
            <div style="font-family: var(--font-display); font-size: 30px; font-weight: 800; color: var(--text); letter-spacing: -0.03em; line-height: 1.1; word-wrap: break-word; overflow-wrap: break-word; width: 100%;" class="hero-time-display">
              ${timeString}
            </div>
          </div>

          <div style="display: flex; flex-direction: column; gap: 4px; align-items: center; border-top: 1px dashed var(--card-border); padding-top: 14px; width: 100%; box-sizing: border-box;">
            <div style="font-size: 12px; font-weight: 600; color: var(--text-dim);">Set charger current to</div>
            <div style="font-family: var(--font-display); font-size: 44px; font-weight: 900; color: var(--blue); line-height: 1.1; letter-spacing: -0.02em; text-shadow: 0 2px 10px rgba(0, 168, 255, 0.1);">
              ${currentString}
            </div>
          </div>

          <div style="font-size: 13px; line-height: 1.45; color: var(--text-dim); border-top: 1px solid var(--card-border); padding-top: 12px; width: 100%; font-weight: 500; box-sizing: border-box; text-align: center;">
            ${tierExplanation}
          </div>
        </div>

        <!-- Right Column: Vehicle & Supporting Details -->
        <div style="display: flex; flex-direction: column; justify-content: space-between; gap: 12px; min-width: 0; width: 100%; box-sizing: border-box;">
          
          <div class="active-vehicle-showcase" style="display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 14px; border: 1px solid var(--card-border); background: var(--bg-elevated); border-radius: var(--radius-md); text-align: center; box-shadow: inset 0 1px 2px rgba(0,0,0,0.02); width: 100%; box-sizing: border-box; flex-grow: 1;">
            <div class="vehicle-thumbnail-wrapper" style="width: 100%; max-width: 280px; height: 110px; display: flex; align-items: center; justify-content: center; margin-bottom: 8px; filter: drop-shadow(0 4px 6px rgba(0,0,0,0.05));">
              ${getVehicleThumbnailHTML(settings.ev.vehicleName)}
            </div>
            <div class="vehicle-display-name card-title" style="margin-bottom: 4px;">
              ${escapeHTML(settings.ev.vehicleName) || 'Custom EV'}
            </div>
            <div class="vehicle-category-badge" style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-dim); background: var(--border); padding: 2px 8px; border-radius: 20px;">
              ${getVehicleCategoryName(settings.ev.vehicleName)}
            </div>
          </div>

          <div>
            <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-faint); margin: 4px 0 2px; letter-spacing: 0.05em; width: 100%;">Supporting Details</div>
            
            <div class="hero-rec-grid" style="margin: 0 0 12px; padding: 10px 0; border-bottom: 1px solid var(--card-border); border-top: 1px solid var(--card-border); width: 100%; box-sizing: border-box;">
              <div class="hero-rec-item">
                <span class="hero-rec-label">Solar Coverage</span>
                <span class="hero-rec-value" style="font-size: 15px; display: flex; align-items: center; height: 24px;">${confidenceString}</span>
              </div>
              <div class="hero-rec-item">
                <span class="hero-rec-label">Grid Energy</span>
                <span class="hero-rec-value" style="font-size: 15px; display: flex; align-items: center; height: 24px; color: var(--text-dim);">${bestWindow ? `${expectedGridImportKWh.toFixed(1)} kWh` : '0.0 kWh'}</span>
              </div>
              <div class="hero-rec-item">
                <span class="hero-rec-label">Estimated Solar</span>
                <span class="hero-rec-value" style="font-size: 15px; display: flex; align-items: center; height: 24px; color: var(--green);">${SolarEstimator.totalKWh(hours).toFixed(1)} kWh</span>
              </div>
            </div>

            <p class="status-reason" style="margin: 0; line-height: 1.5; font-size: 13px; color: var(--text-dim);">${explanation}</p>
          </div>

        </div>
      </div>
    `;
  }

  function renderCurrentWeather(forecast, dateStr, sun) {
    const strip = document.getElementById('weather-strip');
    if (!strip) return;

    const dayIdx = forecast.daily.time.indexOf(dateStr);
    if (dayIdx === -1) return;

    const code = forecast.daily.weather_code[dayIdx];
    const desc = Weather.describeWeatherCode(code);
    
    const hours = cachedGroupedHours[dateStr] || [];
    const totalKW = SolarEstimator.totalKWh(hours);
    const bestWindow = RecommendationEngine.findBestWindow(hours);

    const isToday = dayIdx === 0;
    const titleLabel = isToday ? "Today's Forecast" : `${fmtDay(dateStr)}'s Forecast`;

    // Analyze morning (6 AM to 12 PM) vs afternoon (12 PM to 6 PM)
    const morningSlots = hours.filter(h => {
      const hr = new Date(h.time).getHours();
      return hr >= 6 && hr < 12;
    });
    const afternoonSlots = hours.filter(h => {
      const hr = new Date(h.time).getHours();
      return hr >= 12 && hr < 18;
    });

    function getPeriodSummary(slots, isMorning) {
      if (slots.length === 0) {
        return {
          text: isMorning ? "Quiet morning." : "Quiet afternoon.",
          icon: isMorning ? "🌅" : "🌇"
        };
      }
      
      const avgCloud = slots.reduce((s, h) => s + (h.cloud || 0), 0) / slots.length;
      const maxPrecip = Math.max(...slots.map(h => h.precip || 0));
      const hasThunder = slots.some(h => [95, 96, 99].includes(h.weatherCode));
      const hasRain = slots.some(h => (h.precip > 0.5) || [51, 53, 55, 61, 63, 65, 80, 81, 82].includes(h.weatherCode));
      const hasSnow = slots.some(h => [71, 73, 75, 77, 85, 86].includes(h.weatherCode));

      const periodName = isMorning ? "Morning" : "Afternoon";

      if (hasThunder) {
        const thunderSlot = slots.find(h => [95, 96, 99].includes(h.weatherCode));
        if (thunderSlot) {
          const hr = new Date(thunderSlot.time).getHours();
          const hrStr = hr === 12 ? "12 PM" : hr > 12 ? `${hr - 12} PM` : `${hr} AM`;
          return {
            text: `Thunderstorms expected after ${hrStr}.`,
            icon: "⛈️"
          };
        }
        return {
          text: `${periodName} thunderstorms expected.`,
          icon: "⛈️"
        };
      }
      if (hasRain) {
        const rainSlot = slots.find(h => h.precip > 0.5);
        if (rainSlot) {
          const hr = new Date(rainSlot.time).getHours();
          const hrStr = hr === 12 ? "12 PM" : hr > 12 ? `${hr - 12} PM` : `${hr} AM`;
          return {
            text: `Rain showers expected around ${hrStr}.`,
            icon: "🌧️"
          };
        }
        return {
          text: `Showers expected in the ${periodName.toLowerCase()}.`,
          icon: "🌦️"
        };
      }
      if (hasSnow) {
        return {
          text: `Snow expected in the ${periodName.toLowerCase()}.`,
          icon: "❄️"
        };
      }

      if (avgCloud < 20) {
        return {
          text: isMorning ? "Morning sunshine." : "Sunny afternoon.",
          icon: "☀️"
        };
      } else if (avgCloud < 60) {
        return {
          text: isMorning ? "Partly cloudy morning." : "Partly cloudy afternoon.",
          icon: "⛅"
        };
      } else {
        return {
          text: isMorning ? "Overcast morning." : "Mostly cloudy afternoon.",
          icon: "☁️"
        };
      }
    }

    const morningResult = getPeriodSummary(morningSlots, true);
    const afternoonResult = getPeriodSummary(afternoonSlots, false);

    let actionableAdvice = "Postpone charging if possible.";
    let adviceIcon = "🔴";
    let adviceColor = "var(--text-dim)";
    if (bestWindow) {
      const startHr = new Date(bestWindow.start).getHours();
      let endHr = new Date(bestWindow.end).getHours() + 1; // standard window range end hour
      if (endHr > 24) endHr = 24;

      const formatHourDisplay = (hr) => {
        if (hr === 0 || hr === 24) return "12 AM";
        if (hr === 12) return "12 PM";
        return hr > 12 ? `${hr - 12} PM` : `${hr} AM`;
      };

      const startStr = formatHourDisplay(startHr);
      const endStr = formatHourDisplay(endHr);

      if (endHr <= 13) {
        actionableAdvice = `Finish charging before ${endStr}.`;
        adviceIcon = "🟢";
        adviceColor = "var(--green)";
      } else if (startHr >= 13) {
        actionableAdvice = `Delay charging until afternoon (${startStr}).`;
        adviceIcon = "🟡";
        adviceColor = "var(--orange)";
      } else {
        actionableAdvice = `Optimize charging between ${startStr} and ${endStr}.`;
        adviceIcon = "🟢";
        adviceColor = "var(--green)";
      }
    } else {
      if (totalKW < 5) {
        actionableAdvice = "Postpone charging if possible.";
        adviceIcon = "🔴";
        adviceColor = "var(--orange)";
      } else {
        actionableAdvice = "Throttle charging rate to match panel output.";
        adviceIcon = "🟡";
        adviceColor = "var(--orange)";
      }
    }

    strip.innerHTML = `
      <div style="display: flex; flex-direction: column; gap: 14px; width: 100%;">
        <div style="border-bottom: 1px solid var(--card-border); padding-bottom: 8px; width: 100%;">
          <h3 class="card-title">${titleLabel}</h3>
        </div>
        <div style="display: flex; flex-direction: column; gap: 12px; margin-top: 4px;">
          <div class="row-flex-gap">
            <span class="icon-inline">${morningResult.icon}</span>
            <span>${morningResult.text}</span>
          </div>
          <div class="row-flex-gap">
            <span class="icon-inline">${afternoonResult.icon}</span>
            <span>${afternoonResult.text}</span>
          </div>
          <div style="display: flex; align-items: center; gap: 12px; font-size: 14px; font-weight: 600; color: ${adviceColor};">
            <span class="icon-inline">${adviceIcon}</span>
            <span>${actionableAdvice}</span>
          </div>
        </div>
      </div>
    `;
  }

  function renderChart(todayHours, bestWindow, arrayKW) {
    const ctx = document.getElementById('solar-chart');
    if (!ctx) return;
    const labels = todayHours.map(h => fmtHour(h.time));
    const solarData = todayHours.map(h => h.kw);

    const styles = getComputedStyle(document.documentElement);
    const green = styles.getPropertyValue('--green').trim();
    const greenSoft = styles.getPropertyValue('--green-soft').trim();
    const textDim = styles.getPropertyValue('--text-dim').trim();
    const gridColor = styles.getPropertyValue('--card-border').trim();

    document.getElementById('arc-total').textContent =
      `${SolarEstimator.totalKWh(todayHours).toFixed(1)} kWh estimated`;

    const chargingBandPlugin = {
      id: 'chargingBand',
      beforeDraw(chart) {
        if (!bestWindow || !bestWindow.hours || bestWindow.hours.length === 0) return;
        const { ctx: c, chartArea, scales } = chart;
        if (!chartArea) return;

        const windowTimes = bestWindow.hours.map(h => h.time);
        if (windowTimes.length === 0) return;

        const firstTime = windowTimes[0];
        const lastTime = windowTimes[windowTimes.length - 1];
        const startIndex = todayHours.findIndex(h => h.time === firstTime);
        const endIndex = todayHours.findIndex(h => h.time === lastTime);

        if (startIndex === -1 || endIndex === -1) return;

        const xScale = scales.x;
        let xStart = xScale.getPixelForValue(startIndex);
        let xEnd = xScale.getPixelForValue(endIndex);

        if (xStart === xEnd) {
          xStart -= 15;
          xEnd += 15;
        }

        c.save();
        
        // Translucent green band
        c.fillStyle = 'rgba(46, 213, 115, 0.12)';
        c.fillRect(xStart, chartArea.top, xEnd - xStart, chartArea.bottom - chartArea.top);

        // Subtle vertical borders
        c.strokeStyle = 'rgba(46, 213, 115, 0.4)';
        c.lineWidth = 1.5;
        c.setLineDash([4, 4]);
        c.beginPath();
        c.moveTo(xStart, chartArea.top);
        c.lineTo(xStart, chartArea.bottom);
        c.moveTo(xEnd, chartArea.top);
        c.lineTo(xEnd, chartArea.bottom);
        c.stroke();
        
        c.restore();
      },
      afterDraw(chart) {
        if (!bestWindow || !bestWindow.hours || bestWindow.hours.length === 0) return;
        const { ctx: c, chartArea, scales } = chart;
        if (!chartArea) return;

        const windowTimes = bestWindow.hours.map(h => h.time);
        if (windowTimes.length === 0) return;

        const firstTime = windowTimes[0];
        const lastTime = windowTimes[windowTimes.length - 1];
        const startIndex = todayHours.findIndex(h => h.time === firstTime);
        const endIndex = todayHours.findIndex(h => h.time === lastTime);

        if (startIndex === -1 || endIndex === -1) return;

        const xScale = scales.x;
        let xStart = xScale.getPixelForValue(startIndex);
        let xEnd = xScale.getPixelForValue(endIndex);

        if (xStart === xEnd) {
          xStart -= 15;
          xEnd += 15;
        }

        c.save();
        const startStr = fmtTime(bestWindow.start).replace(':00', '');
        const endStr = fmtTime(bestWindow.end).replace(':00', '');
        const text = `⚡ RECOMMENDED: ${startStr} – ${endStr}`;
        c.font = 'bold 9.5px var(--font-sans)';
        const textWidth = c.measureText(text).width;
        
        const middleX = xStart + (xEnd - xStart) / 2;
        const badgeWidth = textWidth + 16;
        const badgeHeight = 18;
        const badgeX = Math.max(chartArea.left + 4, Math.min(middleX - badgeWidth / 2, chartArea.right - badgeWidth - 4));
        const badgeY = chartArea.top + 6;

        // Draw pill background
        c.fillStyle = 'rgba(46, 213, 115, 0.9)';
        c.shadowColor = 'rgba(0, 0, 0, 0.1)';
        c.shadowBlur = 4;
        c.shadowOffsetY = 2;
        c.beginPath();
        if (c.roundRect) {
          c.roundRect(badgeX, badgeY, badgeWidth, badgeHeight, 9);
        } else {
          c.rect(badgeX, badgeY, badgeWidth, badgeHeight);
        }
        c.fill();

        // Draw pill text
        c.shadowColor = 'transparent';
        c.shadowBlur = 0;
        c.shadowOffsetY = 0;
        c.fillStyle = '#ffffff';
        c.textAlign = 'left';
        c.textBaseline = 'middle';
        c.fillText(text, badgeX + 8, badgeY + badgeHeight / 2);
        c.restore();
      }
    };

    if (chartInstance) chartInstance.destroy();
    chartInstance = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: 'Estimated solar (kW)',
            data: solarData,
            borderColor: green,
            backgroundColor: (c) => {
              const g = c.chart.ctx.createLinearGradient(0, 0, 0, 220);
              g.addColorStop(0, greenSoft);
              g.addColorStop(1, 'transparent');
              return g;
            },
            fill: true,
            tension: 0.35,
            pointRadius: 0,
            borderWidth: 2.5
          }
        ]
      },
      plugins: [chargingBandPlugin],
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (item) => `${item.formattedValue} kW`
            }
          }
        },
        scales: {
          x: { grid: { display: false }, ticks: { color: textDim, maxTicksLimit: 8, font: { family: 'JetBrains Mono', size: 10 } } },
          y: { beginAtZero: true, suggestedMax: arrayKW, grid: { color: gridColor }, ticks: { color: textDim, font: { family: 'JetBrains Mono', size: 10 } } }
        }
      }
    });
  }

  function renderWindowCard(bestWindow, evCfg, todayKWh) {
    const grid = document.getElementById('window-grid');
    if (!bestWindow) {
      grid.innerHTML = `<div class="window-stat" role="listitem"><div class="wg-label">Status</div><div class="wg-value">No solid window</div></div>`;
      return;
    }
    
    const totalGridImportWh = bestWindow.hours.reduce((sum, h) => sum + (h.gridImportW || 0), 0);
    const totalGridImportKWh = totalGridImportWh / 1000;

    const stats = [
      ['Window start', fmtTime(bestWindow.start)],
      ['Window end', fmtTime(bestWindow.end)],
      ['Rec. current (Median)', `${bestWindow.medianAmps}A`],
      ['Peak current', `${bestWindow.peakAmps}A`],
      ['Expected solar', `${bestWindow.solarKWh.toFixed(1)} kWh`],
      ['Est. grid import', `${totalGridImportKWh.toFixed(1)} kWh`]
    ];
    grid.innerHTML = stats.map(([label, value]) =>
      `<div class="window-stat" role="listitem"><div class="wg-label">${label}</div><div class="wg-value">${value}</div></div>`
    ).join('');
  }

  function renderDailyGrid(data, grouped, sunMap, settings) {
    const el = document.getElementById('daily-grid');
    el.innerHTML = data.daily.time.map((dateStr, i) => {
      const hours = grouped[dateStr] || [];
      const kwh = SolarEstimator.totalKWh(hours);
      const sun = sunMap[dateStr];
      const daylightHrs = sun ? (new Date(sun.sunset).getTime() - new Date(sun.sunrise).getTime()) / 3600000 : 10;
      const rating = RecommendationEngine.rateDay(kwh, settings.solar.arrayKW, daylightHrs);
      const icon = Weather.describeWeatherCode(data.daily.weather_code[i]);
      const meta = statusMeta(rating);

      const isSelected = dateStr === selectedDate;
      const activeBorder = isSelected ? 'border: 2px solid var(--green); transform: translateY(-2px); box-shadow: 0 4px 12px var(--green-soft);' : 'cursor: pointer;';

      const starMap = {
        excellent: '★★★★★',
        good:      '★★★★☆',
        fair:      '★★★☆☆',
        poor:      '★★☆☆☆',
        none:      '★☆☆☆☆'
      };
      const stars = starMap[rating.rating] || '★★★☆☆';

      return `
      <div class="day-card" data-date="${dateStr}" role="listitem" tabindex="0" style="${activeBorder} font-size:12.5px; display:flex; flex-direction:column; gap:6px; transition: all 0.2s ease;">
        <span class="d-name" style="font-size:13px; font-weight:700;">${i === 0 ? 'Today' : fmtDay(dateStr)}</span>
        <span class="d-icon" style="font-size:24px; margin: 4px 0;">${icon.icon}</span>
        <span class="d-stars" style="color: var(--orange); font-size:13px; letter-spacing:1px; font-weight:bold;">${stars}</span>
        <span class="d-kwh" style="color:var(--green); font-size:13.5px; font-weight:700; margin-top:2px;">${kwh.toFixed(1)} kWh</span>
      </div>`;
    }).join('');

    el.querySelectorAll('.day-card').forEach(card => {
      card.addEventListener('click', () => {
        const d = card.getAttribute('data-date');
        displayDay(d);
      });
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          displayDay(card.getAttribute('data-date'));
        }
      });
    });
  }

  function scheduleRefresh() {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (currentSettings) loadAndRender(currentSettings, true);
    }, REFRESH_MS);
  }

  function start(settings) {
    document.getElementById('dashboard').classList.remove('hidden');
    loadAndRender(settings);
    scheduleRefresh();
  }

  function initStickyNavigation() {
    const sections = [
      { id: 'recommendation-card', link: document.querySelector('.sticky-nav a[href="#recommendation-card"]') },
      { id: 'timeline-card', link: document.querySelector('.sticky-nav a[href="#timeline-card"]') },
      { id: 'weather-strip', link: document.querySelector('.sticky-nav a[href="#weather-strip"]') }
    ];

    function updateActiveLink() {
      let activeSection = null;
      const scrollPos = window.scrollY + 140; 

      for (const sect of sections) {
        const el = document.getElementById(sect.id);
        if (el) {
          const top = el.offsetTop;
          const height = el.offsetHeight;
          if (scrollPos >= top && scrollPos < top + height) {
            activeSection = sect;
          }
        }
      }

      if (window.scrollY < 100) {
        activeSection = sections[0];
      }

      sections.forEach(sect => {
        if (sect.link) {
          if (sect === activeSection) {
            sect.link.classList.add('active');
          } else {
            sect.link.classList.remove('active');
          }
        }
      });
    }

    window.addEventListener('scroll', updateActiveLink, { passive: true });
    updateActiveLink();
  }

  function boot() {
    const saved = Settings.load();
    if (saved && Settings.isComplete(saved)) {
      applyTheme(saved.theme || 'auto');
      start(saved);
    } else {
      applyTheme('auto');
      Settings.initWizard((finished) => start(finished));
    }
    initThemeToggle();
    initStickyNavigation();
    Settings.initSettingsPanel(
      (updated) => { applyTheme(updated.theme || 'auto'); start(updated); },
      () => {
        document.getElementById('dashboard').classList.add('hidden');
        if (refreshTimer) clearInterval(refreshTimer);
        if (tickerTimer) clearInterval(tickerTimer);
        Settings.initWizard((finished) => start(finished));
      }
    );
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // Non-fatal: app still works fully online without a service worker.
      });
    }
  }

  function initOfflineStatus() {
    window.addEventListener('offline', () => showBanner("You're offline — showing the last data that loaded."));
    window.addEventListener('online', () => showBanner(''));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
  registerServiceWorker();
  initOfflineStatus();
})();
