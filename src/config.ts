export const defaultImages = {
  hero: "/images/xlink-hero.png",
  packages:
    "https://images.unsplash.com/photo-1519608487953-e999c86e7455?auto=format&fit=crop&w=2000&q=85",
};

const configuredApiBaseUrl = (
  import.meta.env.VITE_API_BASE_URL ?? ""
).replace(/\/+$/, "");

const proxiedProductionHost = "xlink-iota.vercel.app";
const proxiedProductionApiOrigin = "https://xlink-szuj.onrender.com";

export const apiBaseUrl =
  typeof window !== "undefined" &&
  window.location.hostname === proxiedProductionHost &&
  configuredApiBaseUrl === proxiedProductionApiOrigin
    ? ""
    : configuredApiBaseUrl;

export function getPublicApiUrl(path: string): string {
  return `${apiBaseUrl}${path}`;
}

export function safeImageUrl(value: string | undefined, fallback: string): string {
  if (!value) {
    return fallback;
  }

  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : fallback;
  } catch {
    return fallback;
  }
}
