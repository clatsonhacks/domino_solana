/** Public URLs of this deployment (agent registration files point here). */
export function publicLinks() {
  const apiBase = (process.env.DOMINO_PUBLIC_URL ?? "https://domino-backend-production-987a810b.up.railway.app").replace(/\/$/, "");
  return {
    apiBase,
    mcp: `${apiBase}/mcp`,
    web: (process.env.DOMINO_WEB_URL ?? "https://domino-web-seven.vercel.app").replace(/\/$/, ""),
  };
}
