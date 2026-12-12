export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json; charset=utf-8",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const threadUrl = url.searchParams.get("thread");

    try {
      if (threadUrl) {
        const target = threadUrl.startsWith("http")
          ? threadUrl
          : `https://rotter.net/forum/scoops1/${threadUrl}`;

        const idMatch = target.match(/(\d+)\.shtml/);
        const candidates = [target];
        if (idMatch) {
          candidates.unshift(
            `https://rotter.net/cgi-bin/forum/dcboard.cgi?az=printer_friendly&forum=scoops1&om=${idMatch[1]}`
          );
        }

        // 1. Fast 3-second attempt to fetch full thread & replies
        for (const candidateUrl of candidates) {
          try {
            const { html } = await fetchWithTimeout(candidateUrl, 3000);
            if (!html.includes("goway.gif") && !html.includes("stormcaster.js") && html.length > 1500) {
              const threadData = parseThread(html, target);
              if (threadData.op && threadData.op.content && !threadData.op.content.includes("לא ניתן היה לחלץ")) {
                return new Response(JSON.stringify(threadData), {
                  headers: { ...corsHeaders, "Cache-Control": "public, max-age=45" },
                });
              }
            }
          } catch (e) {
            // Timeout or blocked, move to fast RSS fallback
          }
        }

        // 2. Instant fallback: pull the full opening post from Rotter's RSS description
        try {
          const { html: rssXml } = await fetchWithTimeout("https://rotter.net/rss/rotternews.xml", 3000);
          const rssItems = parseRss(rssXml);
          const matchedItem = rssItems.find(
            (item) => (idMatch && item.url.includes(idMatch[1])) || item.url === target
          );

          if (matchedItem) {
            return new Response(
              JSON.stringify({
                title: matchedItem.title,
                sourceUrl: target,
                op: {
                  author: matchedItem.author || "רוטר.נט",
                  time: matchedItem.time || "היום",
                  content: matchedItem.excerpt || matchedItem.title,
                },
                replies: [
                  {
                    id: 1,
                    author: "מערכת רוטר רידר",
                    time: "",
                    content: "התגובות הפנימיות בפורום מוגנות מפני טעינה אוטומטית. לצפייה בכל התגובות לחץ על 'פתח ברוטר.נט' למעלה.",
                  },
                ],
              }),
              { headers: { ...corsHeaders, "Cache-Control": "public, max-age=45" } }
            );
          }
        } catch (e) {}

        return new Response(
          JSON.stringify({
            title: "סקופ ברוטר.נט",
            sourceUrl: target,
            op: {
              author: "רוטר.נט",
              time: "",
              content: "הגישה לתוכן האשכול מוגבלת בשרת הפורום. לחץ על 'פתח ברוטר.נט' למעלה לצפייה מלאה בדפדפן.",
            },
            replies: [],
          }),
          { headers: corsHeaders }
        );
      }

      // Main feed endpoints
      const endpoints = [
        "https://rotter.net/rss/rotternews.xml",
        "https://rotter.net/scoopscache.html",
      ];

      for (const endpoint of endpoints) {
        try {
          const { html } = await fetchWithTimeout(endpoint, 4000);
          if (html.includes("goway.gif") || html.includes("stormcaster.js")) continue;

          const threads = endpoint.endsWith(".xml") ? parseRss(html) : parseFeed(html);
          if (threads.length > 0) {
            return new Response(JSON.stringify({ threads, source: endpoint }), {
              headers: { ...corsHeaders, "Cache-Control": "public, max-age=45" },
            });
          }
        } catch (e) {}
      }

      return new Response(JSON.stringify({ threads: [], blocked: true }), {
        headers: { ...corsHeaders, "Cache-Control": "no-store" },
      });
    } catch (err) {
      return new Response(
        JSON.stringify({ error: "Worker error", details: err.message }),
        { status: 500, headers: corsHeaders }
      );
    }
  },
};

async function fetchWithTimeout(targetUrl, timeoutMs = 3500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(targetUrl, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "he-IL,he;q=0.9,en-US;q=0.8,en;q=0.7",
        "Referer": "https://rotter.net/",
      },
    });
    const buffer = await res.arrayBuffer();
    const decoder = new TextDecoder("windows-1255");
    return { html: decoder.decode(buffer), status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

function cleanText(str) {
  if (!str) return "";
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}

function parseRss(xml) {
  const threads = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;

  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
    const descMatch = block.match(/<description>([\s\S]*?)<\/description>/i);
    const pubDateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);

    const title = titleMatch ? cleanText(titleMatch[1]) : "";
    const link = linkMatch ? cleanText(linkMatch[1]) : "";
    const excerpt = descMatch ? cleanText(descMatch[1]) : "";
    if (!title || !link) continue;

    const idMatch = link.match(/(\d+\.shtml)/);
    const isUrgent = /ראשוני|דחוף|מתפרץ|הותר לפרסום|חיסול|אזעקות/.test(title);
    const isExclusive = /בלעדי|פרסום ראשון|סקופ/.test(title);

    threads.push({
      id: idMatch ? idMatch[1] : `rss-${threads.length}`,
      url: link,
      title,
      excerpt,
      author: "רוטר.נט",
      time: pubDateMatch ? cleanText(pubDateMatch[1]).slice(17, 22) : "",
      date: "היום",
      repliesCount: 0,
      badge: isUrgent ? "ראשוני" : isExclusive ? "בלעדי" : null,
      urgent: isUrgent,
    });

    if (threads.length >= 60) break;
  }
  return threads;
}

function parseFeed(html) {
  const threads = [];
  const linkRegex = /<a[^>]+href=["']([^"']*?(?:(\d+\.shtml)|dcboard\.cgi\?[^"']*om=(\d+)[^"']*))["'][^>]*>([\s\S]*?)<\/a>/gi;
  const seen = new Set();
  let match;

  while ((match = linkRegex.exec(html)) !== null) {
    const rawHref = match[1];
    const fileId = match[2] || `${match[3]}.shtml`;
    const title = cleanText(match[4]);

    if (!title || title.length < 6 || seen.has(fileId)) continue;
    if (/^(הבא|הקודם|עמוד|תגובה|ארכיון|חדש|\d+)$/.test(title)) continue;

    seen.add(fileId);

    const contextSlice = html.slice(Math.max(0, match.index - 250), Math.min(html.length, match.index + 650));
    const timeMatch = contextSlice.match(/(\d{1,2}:\d{2})/);
    const dateMatch = contextSlice.match(/(\d{1,2}\.\d{1,2}\.\d{2,4})/);
    const authorMatch = contextSlice.match(/<b>([^<]{2,25})<\/b>/i);
    const repliesMatch = contextSlice.match(/\((\d+)\)/);

    const isUrgent = /ראשוני|דחוף|מתפרץ|הותר לפרסום|חיסול|אזעקות/.test(title);
    const isExclusive = /בלעדי|פרסום ראשון|סקופ/.test(title);

    let fullUrl = rawHref;
    if (!rawHref.startsWith("http")) {
      fullUrl = rawHref.startsWith("/")
        ? `https://rotter.net${rawHref}`
        : `https://rotter.net/forum/scoops1/${rawHref}`;
    }

    threads.push({
      id: fileId,
      url: fullUrl,
      title,
      author: authorMatch ? cleanText(authorMatch[1]) : "גולש רוטר",
      time: timeMatch ? timeMatch[1] : "",
      date: dateMatch ? dateMatch[1] : "היום",
      repliesCount: repliesMatch ? parseInt(repliesMatch[1], 10) : 0,
      badge: isUrgent ? "ראשוני" : isExclusive ? "בלעדי" : null,
      urgent: isUrgent,
    });

    if (threads.length >= 60) break;
  }

  return threads;
}

function parseThread(html, sourceUrl) {
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? cleanText(titleMatch[1]).replace(/ - רוטר\.נט.*$/, "") : "אשכול סקופים";

  const blocks = html.split(/<table[^>]*width=["']?100%["']?[^>]*>/i);
  const posts = [];

  for (const block of blocks) {
    const metaMatch = block.match(/(\d{1,2}\.\d{1,2}\.\d{2,4})\s+(\d{1,2}:\d{2})/);
    if (!metaMatch) continue;

    const authorMatch = block.match(/<b>([^<]{2,30})<\/b>/i);
    const tdMatches = [...block.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)];
    let longestBody = "";

    for (const td of tdMatches) {
      const txt = cleanText(td[1]);
      if (txt.length > longestBody.length && !txt.includes("כל הזכויות שמורות")) {
        longestBody = txt;
      }
    }

    if (longestBody && longestBody.length > 5) {
      posts.push({
        id: posts.length + 1,
        author: authorMatch ? cleanText(authorMatch[1]) : `מגיב #${posts.length}`,
        time: `${metaMatch[2]} · ${metaMatch[1]}`,
        content: longestBody,
        isOp: posts.length === 0,
      });
    }

    if (posts.length >= 80) break;
  }

  return {
    title: pageTitle,
    sourceUrl,
    op: posts[0] || {
      author: "פותח האשכול",
      time: "",
      content: "לא ניתן היה לחלץ את תוכן ההודעה הראשית.",
    },
    replies: posts.slice(1),
  };
}
