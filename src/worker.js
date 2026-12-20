import { getStreams } from "./scraper.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function decodeConfig(encoded) {
  if (!encoded) return {};
  try {
    const json = atob(decodeURIComponent(encoded));
    return JSON.parse(json);
  } catch (_) {
    return {};
  }
}

function buildManifest(config) {
  return {
    id: "org.showboxfeb.addon",
    version: "1.0.0",
    name: config.addonName || "ShowBoxFeb",
    description: "Direct ShowBox + FebBox HLS addon with customizable stream formatters.",
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "tmdb:"],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false }
  };
}

function parseStreamId(type, rawId) {
  const cleanId = rawId.replace(/\.json$/, "");
  if (type === "series" && cleanId.includes(":")) {
    const [mediaId, seasonStr, episodeStr] = cleanId.split(":");
    return {
      mediaType: "tv",
      id: mediaId,
      seasonNum: Number(seasonStr),
      episodeNum: Number(episodeStr)
    };
  }
  return {
    mediaType: type === "series" ? "tv" : "movie",
    id: cleanId,
    seasonNum: null,
    episodeNum: null
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);

    let config = {};
    let routeParts = parts;
    if (parts[0] && parts[0].length > 20 && !["manifest.json", "stream", "configure"].includes(parts[0])) {
      config = decodeConfig(parts[0]);
      routeParts = parts.slice(1);
    }

    if (routeParts[0] === "manifest.json") {
      return new Response(JSON.stringify(buildManifest(config)), {
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
      });
    }

    if (routeParts[0] === "stream" && routeParts.length >= 3) {
      const type = routeParts[1];
      const streamId = routeParts.slice(2).join("/");
      const parsed = parseStreamId(type, streamId);

      const { streams, timings } = await getStreams({
        ...parsed,
        settings: config
      });

      return new Response(JSON.stringify({ streams }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json",
          "Server-Timing": `meta;dur=${timings.metaMs || 0}, search;dur=${timings.searchMs || 0}, febbox;dur=${timings.febboxHlsMs || 0}, total;dur=${timings.totalMs || 0}`
        }
      });
    }

    if (routeParts[0] === "configure" || routeParts.length === 0) {
      return env.ASSETS.fetch(new Request(new URL("/configure.html", url.origin)));
    }

    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  }
};
