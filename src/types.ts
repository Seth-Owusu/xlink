export interface HotspotPackage {
  id: string;
  name: string;
  description?: string;
  pricePesewas: number;
  currency: "GHS";
  validityHours: number;
  benefits?: string[];
}

export type PortalSectionOrder =
  | "hero-advertisements-packages"
  | "hero-packages-advertisements"
  | "advertisements-hero-packages"
  | "advertisements-packages-hero"
  | "packages-hero-advertisements"
  | "packages-advertisements-hero";

export interface PortalLayout {
  sectionOrder: PortalSectionOrder;
  heroAlignment: "left" | "center";
  heroHeight: "compact" | "standard" | "tall";
  advertPosition: "left" | "center" | "right";
  advertSize: "small" | "medium" | "large";
  packageColumns: 1 | 2 | 3 | 4;
  theme: "original" | "ocean" | "forest" | "sunset";
  typography: "system" | "modern" | "classic";
}

export interface PublicSiteSettings {
  portalName?: string;
  heroTitle?: string;
  portalMessage?: string;
  logoUrl?: string;
  packageDisplayEnabled?: boolean;
  layout?: PortalLayout;
  advertScrollDurationSeconds?: number;
  advertisements?: Array<{
    id: string;
    title: string;
    description: string;
    imageUrl: string;
    linkUrl: string;
  }>;
  images?: {
    heroUrl?: string;
    packagesUrl?: string;
  };
  paymentMethods?: string[];
  support?: {
    phone?: string;
    hours?: string;
  };
  defaultLanguage?: "en" | "fr";
  supportedLanguages?: Array<"en" | "fr">;
}
