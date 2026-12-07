import type { SourceEntry } from "./types.js";

/**
 * The source register: which publishers the oracle reads, how much their word counts (tier)
 * and who owns them. Tiers are data chosen by people, never by a model or a page.
 * Every feed here is a public RSS feed the publisher offers for feed readers.
 */
export const STARTER_SOURCES: SourceEntry[] = [
  // tier 1: the bodies that make the facts
  { sourceId: "whitehouse", name: "The White House", tier: 1, ownerGroup: "US Executive Office", feeds: ["https://www.whitehouse.gov/presidential-actions/feed/"], origins: ["www.whitehouse.gov", "whitehouse.gov"] },
  { sourceId: "ustr", name: "Office of the US Trade Representative", tier: 1, ownerGroup: "US Executive Office", feeds: ["https://www.ustr.gov/rss.xml"], origins: ["ustr.gov", "www.ustr.gov"] },
  { sourceId: "fed", name: "Federal Reserve Board", tier: 1, ownerGroup: "Federal Reserve", feeds: ["https://www.federalreserve.gov/feeds/press_all.xml"], origins: ["www.federalreserve.gov", "federalreserve.gov"] },
  // tier 2: news; decides only together with other independent publishers
  { sourceId: "bbc", name: "BBC News", tier: 2, ownerGroup: "BBC", feeds: ["https://feeds.bbci.co.uk/news/world/us_and_canada/rss.xml", "https://feeds.bbci.co.uk/news/business/rss.xml", "https://feeds.bbci.co.uk/sport/football/rss.xml"], origins: ["www.bbc.com", "www.bbc.co.uk", "bbc.com", "bbc.co.uk"] },
  { sourceId: "npr", name: "NPR", tier: 2, ownerGroup: "NPR", feeds: ["https://feeds.npr.org/1014/rss.xml", "https://feeds.npr.org/1006/rss.xml"], origins: ["www.npr.org", "npr.org"] },
  { sourceId: "guardian", name: "The Guardian", tier: 2, ownerGroup: "Guardian Media Group", feeds: ["https://www.theguardian.com/us-news/rss", "https://www.theguardian.com/business/rss", "https://www.theguardian.com/football/rss"], origins: ["www.theguardian.com", "theguardian.com"] },
  { sourceId: "cnbc", name: "CNBC", tier: 2, ownerGroup: "NBCUniversal", feeds: ["https://www.cnbc.com/id/10000113/device/rss/rss.html", "https://www.cnbc.com/id/100003114/device/rss/rss.html"], origins: ["www.cnbc.com", "cnbc.com"] },
  { sourceId: "nbc", name: "NBC News", tier: 2, ownerGroup: "NBCUniversal", feeds: ["https://feeds.nbcnews.com/nbcnews/public/politics"], origins: ["www.nbcnews.com", "nbcnews.com"] },
  { sourceId: "aljazeera", name: "Al Jazeera", tier: 2, ownerGroup: "Al Jazeera Media Network", feeds: ["https://www.aljazeera.com/xml/rss/all.xml"], origins: ["www.aljazeera.com", "aljazeera.com"] },
  { sourceId: "politico", name: "Politico", tier: 2, ownerGroup: "Axel Springer", feeds: ["https://rss.politico.com/politics-news.xml"], origins: ["www.politico.com", "politico.com"] },
  { sourceId: "fox", name: "Fox News", tier: 2, ownerGroup: "Fox Corporation", feeds: ["https://moxie.foxnews.com/google-publisher/politics.xml"], origins: ["www.foxnews.com", "foxnews.com"] },
  { sourceId: "cbs", name: "CBS News", tier: 2, ownerGroup: "Paramount", feeds: ["https://www.cbsnews.com/latest/rss/politics"], origins: ["www.cbsnews.com", "cbsnews.com"] },
  // sports: match results and team news (BBC Sport and Guardian football are under their publishers above)
  { sourceId: "espn", name: "ESPN", tier: 2, ownerGroup: "Disney", feeds: ["https://www.espn.com/espn/rss/soccer/news"], origins: ["www.espn.com", "espn.com"] },
  // Sky is owned by Comcast, like NBCUniversal, so it does not count as independent of NBC or CNBC
  { sourceId: "sky", name: "Sky Sports", tier: 2, ownerGroup: "NBCUniversal", feeds: ["https://www.skysports.com/rss/11095"], origins: ["www.skysports.com", "skysports.com"] },
];

export class Register {
  private readonly byId: Map<string, SourceEntry>;
  constructor(readonly entries: SourceEntry[] = STARTER_SOURCES) {
    this.byId = new Map(entries.map((e) => [e.sourceId, e]));
  }
  get(sourceId: string): SourceEntry | undefined {
    return this.byId.get(sourceId);
  }
  forUrl(url: string): SourceEntry | undefined {
    let host: string;
    try {
      host = new URL(url).host.toLowerCase();
    } catch {
      return undefined;
    }
    return this.entries.find((e) => e.origins.includes(host));
  }
}
