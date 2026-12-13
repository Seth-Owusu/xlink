import { Package } from "./models/Package.js";

export const initialPackages = [
  {
    name: "Daily Pass",
    description: "24-hour Wi-Fi access.",
    pricePesewas: 700,
    currency: "GHS",
    durationSeconds: 24 * 60 * 60,
  },
  {
    name: "3-Day Pass",
    description: "Wi-Fi access for three days.",
    pricePesewas: 2000,
    currency: "GHS",
    durationSeconds: 3 * 24 * 60 * 60,
  },
  {
    name: "Weekly Pass",
    description: "Wi-Fi access for seven days.",
    pricePesewas: 4000,
    currency: "GHS",
    durationSeconds: 7 * 24 * 60 * 60,
  },
];

export async function seedInitialPackages(packageModel = Package) {
  const existingCount = await packageModel.countDocuments();
  if (existingCount > 0) {
    return 0;
  }

  await packageModel.insertMany(initialPackages);
  return initialPackages.length;
}
