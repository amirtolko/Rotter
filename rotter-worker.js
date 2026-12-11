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

    // בדיקת מטמון (Cache) ל-45 שניות כדי לא להציף את רוטר
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), request);
    let cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
      return cachedResponse;
    }

    const threadUrl = url.searchParams.get("thread");

    try {
      if (threadUrl) {
        // משיכת אשכול ספציפי ותגובות
        const target = threadUrl.startsWith("http")
          ? threadUrl
          : `https://rotter.net/forum/scoops1/${threadUrl}`;
        const html = await fetchWindows1255(target);
        const threadData = parseThread(html, target);

        const response = new Response(JSON.stringify(threadData), {
          headers: { ...corsHeaders, "Cache-Control": "public, max-age=45" },
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } else {
        // משיכת עמוד הסקופים הראשי
        const html = await fetchWindows1255("https://rotter.net/forum/scoops1/");
        const threads = parseFeed(html);

        const response = new Response(JSON.stringify({ threads }), {
          headers: { ...corsHeaders, "Cache-Control": "public, max-age=45" },
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      }
    } catch (err) {
      return new Response(
        JSON.stringify({ error: "Failed to fetch or parse Rotter", details: err.message }),
        { status: 500, headers: corsHeaders }
      );
    }
  },
};

async function fetchWindows1255(targetUrl) {
  const res = await fetch(targetUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      "Accept": "text/html,application/xhtml+xml",
    },
  });
  const buffer = await res.arrayBuffer();
  const decoder = new TextDecoder("windows-1255");
  return decoder.decode(buffer);
}

function cleanText(str) {
  if (!str) return "";
  return str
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

function parseFeed(html) {
  const threads = [];
  // חילוץ קישורים לאשכולות בפורמט הקלאסי של DCForum / רוטר
  const linkRegex = /<a[^>]+href=["']([^"']*?(\d+\.shtml))["'][^>]*>([\s\S]*?)<\/a>/gi;
  const seen = new Set();
  let match;

  while ((match = linkRegex.exec(html)) !== null) {
    const rawHref = match[1];
    const fileId = match[2];
    const title = cleanText(match[3]);

    // סינון קישורי מערכת או כותרות קצרות מדי
    if (!title || title.length < 6 || seen.has(fileId)) continue;
    if (/^(הבא|הקודם|עמוד|תגובה|ארכיון|\d+)$/.test(title)) continue;

    seen.add(fileId);

    // ניסיון לחלץ את שם הכותב, השעה ומספר התגובות מתוך השורה הסמוכה בטבלה
    const contextSlice = html.slice(Math.max(0, match.index - 250), Math.min(html.length, match.index + 650));
    const timeMatch = contextSlice.match(/(\d{1,2}:\d{2})/);
    const dateMatch = contextSlice.match(/(\d{1,2}\.\d{1,2}\.\d{2,4})/);
    const authorMatch = contextSlice.match(/<b>([^<]{2,25})<\/b>/i);
    const repliesMatch = contextSlice.match(/\((\d+)\)/);

    const isUrgent = /ראשוני|דחוף|מתפרץ|הותר לפרסום|חיסול|אזעקות/.test(title);
    const isExclusive = /בלעדי|פרסום ראשון|סקופ/.test(title);

    threads.push({
      id: fileId,
      url: rawHref.startsWith("http") ? rawHref : `https://rotter.net/forum/scoops1/${fileId}`,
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

  // פיצול לפי בלוקים של הודעות בפורום DCForum
  const blocks = html.split(/<table[^>]*width=["']?100%["']?[^>]*>/i);
  const posts = [];

  for (const block of blocks) {
    // חיפוש בלוקים שמכילים תאריך ושעה של הודעה
    const metaMatch = block.match(/(\d{1,2}\.\d{1,2}\.\d{2,4})\s+(\d{1,2}:\d{2})/);
    if (!metaMatch) continue;

    const authorMatch = block.match(/<b>([^<]{2,30})<\/b>/i);
    // ניסיון לחלץ את גוף ההודעה מתוך תאי הטבלה הפנימיים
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
      content: "לא ניתן היה לחלץ את תוכן ההודעה הראשית. ניתן לפתוח את האשכול המקורי באתר.",
    },
    replies: posts.slice(1),
  };
}
