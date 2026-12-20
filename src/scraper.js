const cheerio = require("cheerio-without-node-native");
const CryptoJS = require("crypto-js");

const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
const TMDB_BASE_URL = "https://api.themoviedb.org/3";
const MBP_API_URL = "https://mbpapi.shegu.net/api/api_client/index/";

const APP_KEY = "moviebox";
const APP_ID = "com.tdo.showbox";
const DES_KEY = "123d6cedf626dy54233aa1w6";
const IV_KEY = "wEiphTn!";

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

function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

function normalizeUiToken(rawToken) {
  if (!rawToken) return "";
  const trimmed = String(rawToken).trim();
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
  } catch (_) {
    // Fall back to raw token if not an encrypted envelope.
  }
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
  const isImdb = String(id).startsWith("tt");
  const endpoint = mediaType === "tv" ? "tv" : "movie";
  const url = isImdb
    ? `${TMDB_BASE_URL}/find/${id}?api_key=${TMDB_API_KEY}&external_source=imdb_id`
    : `${TMDB_BASE_URL}/${endpoint}/${id}?api_key=${TMDB_API_KEY}`;

  try {
    const res = await fetchWithTimeout(url, {}, 4500);
    if (!res.ok) return { title: String(id), year: null };
    const data = await res.json();

    if (isImdb) {
      const item = mediaType === "tv" ? data.tv_results?.[0] : data.movie_results?.[0];
      if (!item) return { title: String(id), year: null };
      const date = item.first_air_date || item.release_date || "";
      return { title: item.name || item.title || String(id), year: date ? Number(date.slice(0, 4)) : null };
    }

    const date = data.first_air_date || data.release_date || "";
    return { title: data.name || data.title || String(id), year: date ? Number(date.slice(0, 4)) : null };
  } catch (_) {
    return { title: String(id), year: null };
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
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(signed)
  }, 5000);

  if (!res.ok) return null;
  const json = await res.json();
  const list = json?.data?.list || json?.data || [];
  if (!Array.isArray(list) || list.length === 0) return null;

  const targetYear = year ? String(year) : "";
  const match =
    list.find((item) => targetYear && String(item.year || "").includes(targetYear)) || list[0];
  return match?.id || match?.mid || null;
}

async function fetchFebboxQualityListV4(shareKey, fid, uiCookie) {
  const cookieHeader = uiCookie.startsWith("ui=") ? uiCookie : `ui=${uiCookie}`;
  const url = `https://www.febbox.com/file/player?fid=${encodeURIComponent(fid)}&share_key=${encodeURIComponent(shareKey)}&action=febbox_video_quality_list_v4`;

  const res = await fetchWithTimeout(url, {
    headers: {
      "Cookie": cookieHeader,
      "Referer": "https://www.febbox.com/",
      "Accept": "application/json, text/plain, */*"
    }
  }, 5500);

  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  const streams = [];

  if (Array.isArray(data?.data?.quality_list)) {
    for (const q of data.data.quality_list) {
      const streamUrl = q.url || q.hls_url || q.m3u8;
      if (!streamUrl) continue;
      const quality = getQualityFromName(q.quality || q.label) !== "Unknown"
        ? getQualityFromName(q.quality || q.label)
        : parseQualityFromHlsUrl(streamUrl);
      streams.push({
        name: `ShowBoxFeb HLS`,
        quality,
        size: q.size || "HLS",
        url: streamUrl,
        source: "febbox-v4"
      });
    }
  }

  if (streams.length === 0 && typeof data?.html === "string") {
    const $ = cheerio.load(data.html);
    $("div.file_quality").each((_, el) => {
      const streamUrl = $(el).attr("data-url");
      if (!streamUrl) return;
      const label = $(el).attr("data-quality");
      const quality = getQualityFromName(label) !== "Unknown"
        ? getQualityFromName(label)
        : parseQualityFromHlsUrl(streamUrl);
      streams.push({
        name: `ShowBoxFeb HLS`,
        quality,
        size: $(el).find(".size").text().trim() || "HLS",
        url: streamUrl,
        source: "febbox-html"
      });
    });
  }

  return streams;
}

async function extractFebBoxHlsStreams(showboxId, mediaType, seasonNum, episodeNum, uiCookie) {
  const boxType = mediaType === "tv" ? 2 : 1;
  const sharePageUrl = `https://www.febbox.com/mbp/to_share_page?box_type=${boxType}&mid=${encodeURIComponent(showboxId)}&json=1`;

  const shareRes = await fetchWithTimeout(sharePageUrl, {}, 4500).then((r) => r.json()).catch(() => null);
  const shareLink = shareRes?.data?.share_link || shareRes?.data?.shareLink;
  if (!shareLink) return [];

  const shareKey = shareLink.split("/").pop();
  const rootUrl = `https://www.febbox.com/file/file_share_list?share_key=${encodeURIComponent(shareKey)}`;
  const rootRes = await fetchWithTimeout(rootUrl, { headers: { "Accept-Language": "en" } }, 4500)
    .then((r) => r.json())
    .catch(() => null);

  const rootFiles = rootRes?.data?.file_list || [];
  let targetFiles = [];

  if (mediaType === "movie") {
    targetFiles = rootFiles;
  } else {
    const seasonFolder = rootFiles.find(
      (f) => f.file_name && f.file_name.toLowerCase() === `season ${seasonNum}`
    );
    if (!seasonFolder) return [];

    const seasonUrl = `https://www.febbox.com/file/file_share_list?share_key=${encodeURIComponent(shareKey)}&parent_id=${encodeURIComponent(seasonFolder.fid)}&page=1`;
    const seasonRes = await fetchWithTimeout(seasonUrl, { headers: { "Accept-Language": "en" } }, 4500)
      .then((r) => r.json())
      .catch(() => null);

    const sPad = String(seasonNum).padStart(2, "0");
    const ePad = String(episodeNum).padStart(2, "0");
    targetFiles = (seasonRes?.data?.file_list || []).filter((f) => {
      const n = (f.file_name || "").toLowerCase();
      return n.includes(`s${sPad}e${ePad}`) || n.includes(`s${seasonNum}e${episodeNum}`);
    });
  }

  const settled = await Promise.allSettled(
    targetFiles.map((file) => fetchFebboxQualityListV4(shareKey, file.fid, uiCookie))
  );

  return settled
    .filter((r) => r.status === "fulfilled")
    .flatMap((r) => r.value);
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
      name = `⚡ ShowBoxFeb`;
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
  if (!uiCookie) return { streams: [], timings: { totalMs: Date.now() - t0 } };

  const tMetaStart = Date.now();
  const mediaMeta = await resolveMediaMeta(id, mediaType);
  const tMetaMs = Date.now() - tMetaStart;

  const tSearchStart = Date.now();
  const showboxId = await searchShowBoxDirect(mediaMeta.title, mediaMeta.year, mediaType);
  const tSearchMs = Date.now() - tSearchStart;

  if (!showboxId) {
    return {
      streams: [],
      timings: { metaMs: tMetaMs, searchMs: tSearchMs, totalMs: Date.now() - t0 }
    };
  }

  const tFebStart = Date.now();
  const rawStreams = await extractFebBoxHlsStreams(showboxId, mediaType, seasonNum, episodeNum, uiCookie);
  const tFebMs = Date.now() - tFebStart;

  rawStreams.sort((a, b) => (QUALITY_RANK[b.quality] ?? -2) - (QUALITY_RANK[a.quality] ?? -2));

  const formatter = settings.formatter || "compact";
  const streams = formatStreams(rawStreams, mediaMeta, mediaType, seasonNum, episodeNum, formatter);

  return {
    streams,
    timings: {
      metaMs: tMetaMs,
      searchMs: tSearchMs,
      febboxHlsMs: tFebMs,
      totalMs: Date.now() - t0
    }
  };
}

module.exports = { getStreams };
