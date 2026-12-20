const cheerio = require("cheerio");
const CryptoJS = require("crypto-js");

const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
const TMDB_BASE_URL = "https://api.themoviedb.org/3";
const MBP_API_URL = "https://mbpapi.shegu.net/api/api_client/index/";

const APP_KEY = "moviebox";
const APP_ID = "com.tdo.showbox";
const DES_KEY = "123d6cedf626dy54233aa1w6";
const IV_KEY = "wEiphTn!";

const UPSTREAM_TIMEOUT_MS = 5000;

const QUALITY_RANK = {
  "Original": 6,
  "4K": 5,
  "1440p": 4,
  "1080p": 3,
  "720p": 2,
  "480p": 1,
  "360p": 0,
  "240p": -1,
  "Unknown": -2
};

function fetchWithTimeout(url, options = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

function normalizeUiToken(rawToken) {
  if (!rawToken) return "";
  let trimmed = String(rawToken).trim();
  if (trimmed.toLowerCase().startsWith("ui=")) {
    trimmed = trimmed.slice(3).trim();
  }
  if (!trimmed.startsWith("eyJ")) return trimmed;

  try {
    const decodedStr = CryptoJS.enc.Base64.parse(trimmed).toString(CryptoJS.enc.Utf8);
    const parsed = JSON.parse(decodedStr);
    if (parsed && parsed.encrypt_data) {
      const key = CryptoJS.enc.Utf8.parse(DES_KEY);
      const iv = CryptoJS.enc.Utf8.parse(IV_KEY);
      const plain = CryptoJS.TripleDES.decrypt(parsed.encrypt_data, key, {
        iv,
        mode: CryptoJS.mode.CBC,
        padding: CryptoJS.pad.Pkcs7
      }).toString(CryptoJS.enc.Utf8);
      const payload = JSON.parse(plain);
      if (payload && payload.uid) return String(payload.uid);
    }
  } catch (_) {}
  return trimmed;
}

function signShowBoxPayload(moduleName, paramsObj) {
  const bodyJson = JSON.stringify({
    app_key: APP_KEY,
    app_id: APP_ID,
    module: moduleName,
    ...paramsObj
  });

  const key = CryptoJS.enc.Utf8.parse(DES_KEY);
  const iv = CryptoJS.enc.Utf8.parse(IV_KEY);
  const encrypted = CryptoJS.TripleDES.encrypt(bodyJson, key, {
    iv,
    mode: CryptoJS.mode.CBC,
    padding: CryptoJS.pad.Pkcs7
  }).toString();

  const sign = CryptoJS.MD5(`${encrypted}${DES_KEY}`).toString();
  return { data: encrypted, sign };
}

function getQualityFromName(qualityStr) {
  if (!qualityStr) return "Unknown";
  const q = String(qualityStr).toUpperCase();
  if (q === "ORG" || q === "ORIGINAL") return "Original";
  if (q === "4K" || q === "2160P") return "4K";
  if (q === "1440P" || q === "2K") return "1440p";
  if (q === "1080P" || q === "FHD") return "1080p";
  if (q === "720P" || q === "HD") return "720p";
  if (q === "480P" || q === "SD") return "480p";
  if (q === "360P") return "360p";
  if (q === "240P") return "240p";

  const match = q.match(/(\d{3,4})P?/);
  if (!match) return "Unknown";
  const px = parseInt(match[1], 10);
  if (px >= 2160) return "4K";
  if (px >= 1440) return "1440p";
  if (px >= 1080) return "1080p";
  if (px >= 720) return "720p";
  if (px >= 480) return "480p";
  if (px >= 360) return "360p";
  return "240p";
}

function parseQualityFromHlsUrl(url) {
  try {
    const parsed = new URL(url);
    const q = parsed.searchParams.get("quality") || parsed.searchParams.get("q");
    return getQualityFromName(q);
  } catch (_) {
    return "Unknown";
  }
}

async function resolveMediaMeta(id, mediaType) {
  const raw = String(id).replace(/^tmdb:/i, "");
  const isImdb = raw.startsWith("tt");
  const endpoint = mediaType === "tv" ? "tv" : "movie";
  const url = isImdb
    ? `${TMDB_BASE_URL}/find/${raw}?api_key=${TMDB_API_KEY}&external_source=imdb_id`
    : `${TMDB_BASE_URL}/${endpoint}/${raw}?api_key=${TMDB_API_KEY}`;

  try {
    const res = await fetchWithTimeout(url, {}, 4500);
    if (!res.ok) return { title: raw, year: null };
    const data = await res.json();

    if (isImdb) {
      const item = mediaType === "tv" ? data.tv_results?.[0] : data.movie_results?.[0];
      if (!item) return { title: raw, year: null };
      const date = item.first_air_date || item.release_date || "";
      return { title: item.name || item.title || raw, year: date ? Number(date.slice(0, 4)) : null };
    }

    const date = data.first_air_date || data.release_date || "";
    return { title: data.name || data.title || raw, year: date ? Number(date.slice(0, 4)) : null };
  } catch (_) {
    return { title: raw, year: null };
  }
}

async function searchShowBoxDirect(title, year, mediaType) {
  const signed = signShowBoxPayload("search", {
    keyword: title,
    year: year || "",
    type: mediaType === "tv" ? 2 : 1
  });

  const res = await fetchWithTimeout(MBP_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0.0.0 Mobile Safari/537.36"
    },
    body: JSON.stringify(signed)
  }, UPSTREAM_TIMEOUT_MS);

  if (!res.ok) return { ids: [], reason: `mbp_http_${res.status}` };
  const json = await res.json().catch(() => null);
  const list = json?.data?.list || json?.data || [];
  if (!Array.isArray(list) || list.length === 0) return { ids: [], reason: "mbp_empty_list" };

  const targetYear = year ? String(year) : "";
  const sorted = [...list].sort((a, b) => {
    const aMatch = targetYear && String(a.year || "").includes(targetYear) ? 1 : 0;
    const bMatch = targetYear && String(b.year || "").includes(targetYear) ? 1 : 0;
    return bMatch - aMatch;
  });

  // Take top 2 candidate IDs so we can check them in parallel without stalling
  const ids = sorted
    .map((item) => item?.id || item?.mid)
    .filter(Boolean)
    .slice(0, 2);

  return { ids, reason: ids.length ? "ok" : "mbp_no_id" };
}

async function fetchFebboxQualityListV4(shareKey, fid, uiCookie) {
  const headers = {
    "Cookie": `ui=${uiCookie}`,
    "Referer": "https://www.febbox.com/",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*"
  };

  // Single-shot HLS extraction via /file/player (febbox_video_quality_list_v4)
  // No HEAD requests, no size probing, no redirects.
  const v4Url = `https://www.febbox.com/file/player?fid=${encodeURIComponent(fid)}&share_key=${encodeURIComponent(shareKey)}&action=febbox_video_quality_list_v4`;
  const res = await fetchWithTimeout(v4Url, { headers }, UPSTREAM_TIMEOUT_MS);
  if (!res.ok) return [];

  const data = await res.json().catch(() => null);
  const streams = [];

  if (Array.isArray(data?.data?.quality_list)) {
    for (const q of data.data.quality_list) {
      const streamUrl = q.url || q.hls_url || q.m3u8;
      if (!streamUrl) continue;
      const fromUrl = parseQualityFromHlsUrl(streamUrl);
      const quality = fromUrl !== "Unknown" ? fromUrl : getQualityFromName(q.quality || q.label);
      streams.push({
        name: "ShowBoxFeb HLS",
        quality,
        size: q.size || "HLS",
        url: streamUrl,
        source: "febbox-v4"
      });
    }
  }

  // Fallback HTML parse if the response came back as HTML instead of JSON array
  if (streams.length === 0 && typeof data?.html === "string") {
    const $ = cheerio.load(data.html);
    $("div.file_quality").each((_, el) => {
      const streamUrl = $(el).attr("data-url");
      if (!streamUrl) return;
      const fromUrl = parseQualityFromHlsUrl(streamUrl);
      const label = $(el).attr("data-quality");
      const quality = fromUrl !== "Unknown" ? fromUrl : getQualityFromName(label);
      streams.push({
        name: "ShowBoxFeb HLS",
        quality,
        size: $(el).find(".size").text().trim() || "HLS",
        url: streamUrl,
        source: "febbox-html"
      });
    });
  }

  return streams;
}

async function resolveFebBoxTargets(showboxId, mediaType, seasonNum, episodeNum) {
  const boxType = mediaType === "tv" ? 2 : 1;
  const sharePageUrl = `https://www.febbox.com/mbp/to_share_page?box_type=${boxType}&mid=${encodeURIComponent(showboxId)}&json=1`;

  const shareRes = await fetchWithTimeout(sharePageUrl, {}, UPSTREAM_TIMEOUT_MS)
    .then((r) => r.json())
    .catch(() => null);
  const shareLink = shareRes?.data?.share_link || shareRes?.data?.shareLink;
  if (!shareLink) return { targets: [], reason: "no_share_link" };

  const shareKey = shareLink.split("/").pop();
  const rootUrl = `https://www.febbox.com/file/file_share_list?share_key=${encodeURIComponent(shareKey)}`;
  const rootRes = await fetchWithTimeout(rootUrl, { headers: { "Accept-Language": "en" } }, UPSTREAM_TIMEOUT_MS)
    .then((r) => r.json())
    .catch(() => null);

  const rootFiles = rootRes?.data?.file_list || [];
  let targetFiles = [];

  if (mediaType === "movie") {
    targetFiles = rootFiles;
  } else {
    const targetSeason = `season ${Number(seasonNum)}`;
    const seasonFolder = rootFiles.find((f) => {
      const name = (f.file_name || "").toLowerCase().trim();
      return name === targetSeason || name === `season ${String(seasonNum).padStart(2, "0")}`;
    });
    if (!seasonFolder) return { targets: [], reason: "no_season_folder" };

    const seasonUrl = `https://www.febbox.com/file/file_share_list?share_key=${encodeURIComponent(shareKey)}&parent_id=${encodeURIComponent(seasonFolder.fid)}&page=1`;
    const seasonRes = await fetchWithTimeout(seasonUrl, { headers: { "Accept-Language": "en" } }, UPSTREAM_TIMEOUT_MS)
      .then((r) => r.json())
      .catch(() => null);

    const sPad = String(seasonNum).padStart(2, "0");
    const ePad = String(episodeNum).padStart(2, "0");
    targetFiles = (seasonRes?.data?.file_list || []).filter((f) => {
      const n = (f.file_name || "").toLowerCase();
      return (
        n.includes(`s${sPad}e${ePad}`) ||
        n.includes(`s${seasonNum}e${episodeNum}`) ||
        new RegExp(`\\b${Number(episodeNum)}\\b`).test(n)
      );
    });
  }

  return {
    targets: targetFiles.map((file) => ({ shareKey, fid: file.fid })),
    reason: targetFiles.length ? "ok" : "no_episode_file"
  };
}

function formatStreams(rawStreams, mediaMeta, mediaType, seasonNum, episodeNum, formatter = "compact") {
  const epTag = mediaType === "tv" && seasonNum && episodeNum
    ? ` S${String(seasonNum).padStart(2, "0")}E${String(episodeNum).padStart(2, "0")}`
    : "";
  const yearTag = mediaMeta.year ? ` (${mediaMeta.year})` : "";
  const baseTitle = `${mediaMeta.title}${epTag}${yearTag}`;

  return rawStreams.map((s) => {
    const q = s.quality || "Unknown";
    const size = s.size || "HLS";
    let title = `${baseTitle}\n${q} • ${size}`;
    let name = `ShowBoxFeb\n${q}`;

    if (formatter === "detailed") {
      name = "⚡ ShowBoxFeb";
      title = `${baseTitle}\nQuality: ${q} | Size: ${size} | Engine: ${s.source}`;
    } else if (formatter === "minimal") {
      name = q;
      title = `${mediaMeta.title}${epTag}`;
    } else if (formatter === "badge") {
      name = `[${q}] FebBox`;
      title = `${baseTitle} — ${size}`;
    }

    return {
      name,
      title,
      url: s.url,
      behaviorHints: { notWebReady: false }
    };
  });
}

async function getStreams({ id, mediaType = "movie", seasonNum = null, episodeNum = null, settings = {} }) {
  const t0 = Date.now();
  const uiCookie = normalizeUiToken(settings.uiToken || "");
  if (!uiCookie) {
    return { streams: [], reason: "missing_ui_token", timings: { totalMs: Date.now() - t0 } };
  }

  const isBareImdb = String(id).startsWith("tt");
  let mediaMeta = { title: String(id).replace(/^tmdb:/i, ""), year: null };
  let searchRes = { ids: [], reason: "not_run" };

  // (a) ShowBox ID lookup — parallelize TMDb + ShowBox search when we already have a non-tt title/ID
  const tSearchStart = Date.now();
  if (isBareImdb) {
    mediaMeta = await resolveMediaMeta(id, mediaType);
    searchRes = await searchShowBoxDirect(mediaMeta.title, mediaMeta.year, mediaType);
  } else {
    const [metaResult, directSearch] = await Promise.allSettled([
      resolveMediaMeta(id, mediaType),
      searchShowBoxDirect(mediaMeta.title, null, mediaType)
    ]);
    if (metaResult.status === "fulfilled") mediaMeta = metaResult.value;
    if (directSearch.status === "fulfilled" && directSearch.value.ids.length > 0) {
      searchRes = directSearch.value;
    } else {
      searchRes = await searchShowBoxDirect(mediaMeta.title, mediaMeta.year, mediaType);
    }
  }
  const searchMs = Date.now() - tSearchStart;

  if (!searchRes.ids.length) {
    console.log(`[ShowBoxFeb] id=${id} stage=search_failed reason=${searchRes.reason} searchMs=${searchMs}`);
    return {
      streams: [],
      reason: searchRes.reason,
      timings: { searchMs, febboxListMs: 0, febboxHlsMs: 0, totalMs: Date.now() - t0 }
    };
  }

  // (b) FebBox file/episode list — check candidate ShowBox IDs in parallel
  const tListStart = Date.now();
  const listResults = await Promise.allSettled(
    searchRes.ids.map((sbId) => resolveFebBoxTargets(sbId, mediaType, seasonNum, episodeNum))
  );
  const febboxListMs = Date.now() - tListStart;

  const allTargets = listResults
    .filter((r) => r.status === "fulfilled")
    .flatMap((r) => r.value.targets);

  if (!allTargets.length) {
    const firstReason = listResults.find((r) => r.status === "fulfilled")?.value?.reason || "no_targets";
    console.log(`[ShowBoxFeb] id=${id} stage=list_failed reason=${firstReason} searchMs=${searchMs} listMs=${febboxListMs}`);
    return {
      streams: [],
      reason: firstReason,
      timings: { searchMs, febboxListMs, febboxHlsMs: 0, totalMs: Date.now() - t0 }
    };
  }

  // (c) /file/player HLS extraction — parallel across matched files
  const tHlsStart = Date.now();
  const hlsResults = await Promise.allSettled(
    allTargets.map((t) => fetchFebboxQualityListV4(t.shareKey, t.fid, uiCookie))
  );
  const febboxHlsMs = Date.now() - tHlsStart;

  const rawStreams = hlsResults
    .filter((r) => r.status === "fulfilled")
    .flatMap((r) => r.value);

  rawStreams.sort((a, b) => (QUALITY_RANK[b.quality] ?? -2) - (QUALITY_RANK[a.quality] ?? -2));

  const totalMs = Date.now() - t0;
  console.log(
    `[ShowBoxFeb] id=${id} streams=${rawStreams.length} searchMs=${searchMs} listMs=${febboxListMs} hlsMs=${febboxHlsMs} totalMs=${totalMs}`
  );

  const formatter = settings.formatter || "compact";
  const streams = formatStreams(rawStreams, mediaMeta, mediaType, seasonNum, episodeNum, formatter);

  return {
    streams,
    reason: rawStreams.length ? "ok" : "febbox_empty_qualities",
    timings: {
      searchMs,
      febboxListMs,
      febboxHlsMs,
      totalMs
    }
  };
}

module.exports = { getStreams };
