// GENERATED from links.json by frontend scripts/links/generate.mjs. Do not edit.
// The URL builders for every Argus host and tailnet service: every URL in code comes from here.
import { createLinks } from "@/lib/links-core"

// shadcn strips comments when it installs a file, so link-check finds this file by a string in code.
export const VENDORED_BY = "link-check:vendored"

export const REGISTRY = {
  "revision": 6,
  "domain": "example.com",
  "cookieDomain": ".example.com",
  "tailnetHost": "host.example.invalid",
  "entries": [
    {
      "id": "memory",
      "name": "Memory MCP",
      "description": "Your memory-mcp endpoint",
      "bucket": "mcp",
      "status": "live",
      "host": "memory.example.com",
      "path": "/mcp",
      "switcher": false,
      "routes": []
    }
  ]
} as const

export const { appUrl, routeUrl, apiUrl, mcpUrl, tailnetUrl, switcherApps, COOKIE_DOMAIN } = createLinks(REGISTRY)

export type LinkId = (typeof REGISTRY.entries)[number]["id"]
