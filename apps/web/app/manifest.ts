import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "relay",
    short_name: "relay",
    description: "Your coding-agent subscriptions, working as one system. Feed, projects, usage and workers.",
    start_url: "/",
    display: "standalone",
    background_color: "#fbfbfa",
    theme_color: "#3d78a8",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
    // the two pages of a room (docs/OFFICE.md), one step from the installed app's icon
    shortcuts: [
      { name: "In hand", url: "/hand", description: "What waits for you, and the remote for the wall." },
      { name: "Wall", url: "/wall", description: "How things stand, for a screen across the room." },
    ],
  };
}
