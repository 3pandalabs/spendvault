import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "SpendVault",
    short_name: "SpendVault",
    description: "Every card, every receipt, down to the line item.",
    start_url: "/dashboard",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    theme_color: "#09090b",
    background_color: "#09090b",
    categories: ["finance", "productivity"],
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    share_target: {
      action: "/share-target",
      method: "POST",
      enctype: "multipart/form-data",
      params: {
        files: [
          {
            name: "file",
            accept: [
              "application/pdf",
              "text/csv",
              ".csv",
              ".xlsx",
              ".xls",
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              // Quicken / Money downloads.
              ".ofx",
              ".qfx",
              ".qif",
              "application/x-ofx",
              // Receipt photos / screenshots.
              "image/jpeg",
              "image/png",
              "image/webp",
              ".jpg",
              ".jpeg",
              ".png",
              ".webp",
            ],
          },
        ],
      },
    },
  };
}
