export const defaultImages = {
  hero: "/images/xlink-hero.png",
  packages:
    "https://images.unsplash.com/photo-1519608487953-e999c86e7455?auto=format&fit=crop&w=2000&q=85",
};

export const apiBaseUrl = (
  import.meta.env.VITE_API_BASE_URL ?? ""
).replace(/\/+$/, "");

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
