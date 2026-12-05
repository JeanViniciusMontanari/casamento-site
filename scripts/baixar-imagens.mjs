#!/usr/bin/env node
/* =========================================================
    BAIXAR IMAGENS DOS PRESENTES

    Lê app/lib/gifts-data.ts, baixa toda imagem que ainda aponta
    para um site de loja (image: "https://...") e salva em
    public/gifts/. Depois troca o endereço no arquivo para o
    caminho local (image: "/gifts/arquivo.webp").

    Se a foto da loja não existir mais (link quebrado ou arquivo
    vazio), o script tenta sozinho, nesta ordem:
      1. outras versões da mesma foto (lojas Magento, ex.: Havan)
      2. a foto atual que aparece na página do produto (campo link:)
         lida direto do HTML da página
      3. a mesma coisa, abrindo a página num navegador de verdade
         (Playwright, que o projeto já usa para os preços)

    Normalmente você NÃO precisa rodar isso à mão:
      npm run dev     vigia o arquivo: salvou um presente novo, a foto é baixada
      npm run build   baixa tudo o que faltar antes de publicar

    Uso manual:
      node scripts/baixar-imagens.mjs            baixa e atualiza
      node scripts/baixar-imagens.mjs --dry-run  só mostra o que faria
      node scripts/baixar-imagens.mjs --watch    fica vigiando o arquivo
      node scripts/baixar-imagens.mjs --lenient  não devolve erro se alguma falhar
  ========================================================= */

import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { watch as fsWatch } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_FILE =
  process.env.GIFTS_DATA_FILE ?? path.join(ROOT, "app", "lib", "gifts-data.ts");
const OUT_DIR = process.env.GIFTS_OUT_DIR ?? path.join(ROOT, "public", "gifts");
const MANIFEST_FILE = path.join(ROOT, "scripts", "gift-images-manifest.json");
const PUBLIC_PREFIX = "/gifts";

const DRY_RUN = process.argv.includes("--dry-run");
const WATCH = process.argv.includes("--watch");
const SKIP_INITIAL = process.argv.includes("--skip-initial");
// no build/dev uma foto que falhou NÃO pode derrubar o site
const LENIENT = process.argv.includes("--lenient") || WATCH;

const CONCURRENCY = 4;
const TIMEOUT_MS = 30_000;
const MAX_TRIES = 3;
const MIN_BYTES = 500; // abaixo disso quase certamente não é uma foto de verdade

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

const HEADERS_BASE = {
  "User-Agent": USER_AGENT,
  Accept: "image/avif,image/webp,image/apng,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5",
  "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
};

/* ---------- utilidades ---------- */

function slugify(text, max = 50) {
  let slug = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (slug.length > max) {
    // corta na última palavra inteira, para não ficar "...litros-b"
    const cut = slug.slice(0, max);
    const lastDash = cut.lastIndexOf("-");
    slug = lastDash > 15 ? cut.slice(0, lastDash) : cut;
  }

  return slug || "presente";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fatal(message) {
  const err = new Error(message);
  err.fatal = true;
  return err;
}

/** Descobre o formato olhando os primeiros bytes (não confia só no servidor). */
function sniffExtension(buf) {
  if (buf.length < 12) return null;
  const hex = buf.subarray(0, 4).toString("hex");
  if (hex === "89504e47") return "png";
  if (hex.startsWith("ffd8ff")) return "jpg";
  if (buf.subarray(0, 4).toString("ascii") === "GIF8") return "gif";
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "webp";
  if (buf.subarray(4, 12).toString("ascii").startsWith("ftypavif")) return "avif";
  const head = buf.subarray(0, 300).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg")))
    return "svg";
  return null;
}

function looksLikeHtml(buf) {
  const head = buf.subarray(0, 200).toString("utf8").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

const CONTENT_TYPE_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};

/** Confere se os bytes recebidos são mesmo uma imagem. Devolve { buf, ext } ou lança erro. */
function checkImageBuffer(buf, contentType = "") {
  if (looksLikeHtml(buf)) {
    throw fatal("a loja devolveu uma página HTML em vez da imagem (bloqueio?)");
  }
  if (buf.length < MIN_BYTES) {
    throw fatal(`arquivo muito pequeno (${buf.length} bytes)`);
  }

  const type = contentType.split(";")[0].trim().toLowerCase();
  const ext = sniffExtension(buf) ?? CONTENT_TYPE_EXT[type];

  if (!ext) {
    throw fatal(`formato não reconhecido (content-type: ${type || "vazio"})`);
  }

  return { buf, ext };
}

/* ---------- download de uma URL de imagem ---------- */

async function fetchImage(url) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    try {
      const origin = new URL(url).origin;
      const res = await fetch(url, {
        headers: { ...HEADERS_BASE, Referer: `${origin}/` },
        redirect: "follow",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        // 4xx (exceto 429) não adianta repetir
        err.fatal = res.status >= 400 && res.status < 500 && res.status !== 429;
        throw err;
      }

      const buf = Buffer.from(await res.arrayBuffer());
      return checkImageBuffer(buf, res.headers.get("content-type") ?? "");
    } catch (error) {
      lastError = error;
      if (error.fatal || attempt === MAX_TRIES) break;
      await sleep(800 * attempt);
    }
  }

  throw lastError;
}

/* ---------- 1) versões alternativas da mesma foto (lojas Magento, ex.: Havan) ----------
   A URL tem o formato .../product/cache/<hash>/x/y/arquivo.webp, onde <hash> é uma
   versão redimensionada. Se uma versão vier vazia, outra da mesma foto costuma funcionar,
   e sem "cache/<hash>" é a imagem original. */

const MAGENTO_CACHE_HASHES = [
  "74c1057f7991b4edb2bc7bdaa94de933",
  "820af7facfa7aca6eb3c138e3457dc8d",
];

function candidateUrls(url) {
  const list = [url];
  const m = url.match(/^(https?:\/\/[^/]+\/media\/catalog\/product)\/cache\/[0-9a-f]{32}(\/.+)$/i);
  if (!m) return list;

  for (const hash of MAGENTO_CACHE_HASHES) {
    const alt = `${m[1]}/cache/${hash}${m[2]}`;
    if (!list.includes(alt)) list.push(alt);
  }
  list.push(`${m[1]}${m[2]}`); // original, sem cache
  return list;
}

/* ---------- 2) foto atual lida do HTML da página do produto ---------- */

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&#0?38;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'");
}

/** Descarta logo, ícone, banner etc. que não são a foto do produto. */
function isUsableImageUrl(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return false;
    return !/logo|favicon|sprite|placeholder|icon|banner|loading|spinner|blank/i.test(u.pathname);
  } catch {
    return false;
  }
}

function collectJsonLdImages(node, out) {
  if (!node) return;
  if (Array.isArray(node)) return node.forEach((n) => collectJsonLdImages(n, out));
  if (typeof node !== "object") return;

  for (const [key, value] of Object.entries(node)) {
    if (key === "image") {
      const items = Array.isArray(value) ? value : [value];
      for (const item of items) {
        if (typeof item === "string") out.push(item);
        else if (item && typeof item.url === "string") out.push(item.url);
      }
    } else {
      collectJsonLdImages(value, out);
    }
  }
}

function extractImageUrlsFromHtml(html, baseUrl) {
  const found = [];
  const push = (raw) => {
    if (!raw) return;
    try {
      found.push(new URL(decodeEntities(raw.trim()), baseUrl).href);
    } catch {
      /* ignora URL inválida */
    }
  };

  const metaKeys = new Set([
    "og:image",
    "og:image:url",
    "og:image:secure_url",
    "twitter:image",
    "twitter:image:src",
  ]);

  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const key = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase();
    if (key && metaKeys.has(key)) push(tag.match(/\bcontent\s*=\s*["']([^"']+)["']/i)?.[1]);
  }

  for (const m of html.matchAll(/<link\b[^>]*rel\s*=\s*["']image_src["'][^>]*>/gi)) {
    push(m[0].match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1]);
  }

  for (const m of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const images = [];
      collectJsonLdImages(JSON.parse(m[1]), images);
      images.forEach(push);
    } catch {
      /* JSON-LD quebrado: ignora */
    }
  }

  return [...new Set(found)].filter(isUsableImageUrl);
}

async function imageUrlsFromProductPage(pageUrl) {
  const res = await fetch(pageUrl, {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!res.ok) throw new Error(`página do produto: HTTP ${res.status}`);

  const html = await res.text();
  const urls = extractImageUrlsFromHtml(html, res.url);

  if (!urls.length) throw new Error("página do produto sem foto no HTML");
  return urls;
}

/* ---------- 3) foto atual via navegador de verdade (Playwright) ---------- */

let browserPromise = null;
let browserError = null;

async function getBrowser() {
  if (browserError) throw browserError;

  if (!browserPromise) {
    browserPromise = (async () => {
      const { chromium } = await import("playwright");
      return chromium.launch({ headless: true });
    })();

    browserPromise.catch((error) => {
      browserError = new Error(
        `navegador indisponível (${error.message.split("\n")[0]}). ` +
          `Se for falta do Chromium, rode: npx playwright install chromium`,
      );
      browserPromise = null;
    });
  }

  try {
    return await browserPromise;
  } catch {
    throw browserError;
  }
}

async function closeBrowser() {
  if (!browserPromise) return;
  try {
    const browser = await browserPromise;
    await browser.close();
  } catch {
    /* já estava fechado */
  } finally {
    browserPromise = null;
  }
}

async function fetchViaBrowser(pageUrl) {
  const browser = await getBrowser();
  const context = await browser.newContext({
    locale: "pt-BR",
    userAgent: USER_AGENT,
    viewport: { width: 1366, height: 900 },
  });

  try {
    const page = await context.newPage();
    await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: TIMEOUT_MS });
    await page.waitForTimeout(2500);

    const raw = await page.evaluate(() => {
      const out = [];
      for (const sel of ['meta[property="og:image"]', 'meta[name="twitter:image"]']) {
        const v = document.querySelector(sel)?.getAttribute("content");
        if (v) out.push({ url: v, score: 1e12 });
      }
      for (const img of document.images) {
        const url = img.currentSrc || img.src;
        const area = img.naturalWidth * img.naturalHeight;
        if (url && !url.startsWith("data:") && area >= 200 * 200) out.push({ url, score: area });
      }
      return out;
    });

    const base = page.url();
    const urls = [];
    for (const { url } of raw.sort((a, b) => b.score - a.score)) {
      try {
        const abs = new URL(url, base).href;
        if (isUsableImageUrl(abs) && !urls.includes(abs)) urls.push(abs);
      } catch {
        /* ignora */
      }
    }

    if (!urls.length) throw new Error("nenhuma foto encontrada na página (navegador)");

    for (const url of urls.slice(0, 4)) {
      try {
        const res = await context.request.get(url, {
          headers: { Referer: pageUrl },
          timeout: TIMEOUT_MS,
        });
        if (!res.ok()) continue;
        return checkImageBuffer(await res.body(), res.headers()["content-type"] ?? "");
      } catch {
        /* tenta a próxima */
      }
    }

    throw new Error("as fotos da página não puderam ser baixadas (navegador)");
  } finally {
    await context.close();
  }
}

/* ---------- baixa a foto de UM presente, tentando tudo ---------- */

async function downloadForGift(item) {
  const problems = [];

  // 1) a URL do arquivo (e versões alternativas da mesma foto)
  for (const candidate of candidateUrls(item.url)) {
    try {
      const fetched = await fetchImage(candidate);
      return { ...fetched, how: candidate === item.url ? "direto" : "versão alternativa da foto" };
    } catch (error) {
      if (candidate === item.url) problems.push(error.message);
    }
  }

  if (!item.link) return { error: problems[0] ?? "sem link do produto para procurar a foto" };

  // 2) foto atual lida do HTML da página do produto
  try {
    const urls = await imageUrlsFromProductPage(item.link);

    for (const url of urls.slice(0, 4)) {
      for (const candidate of candidateUrls(url)) {
        try {
          const fetched = await fetchImage(candidate);
          return { ...fetched, how: "foto atual da página do produto" };
        } catch {
          /* tenta a próxima */
        }
      }
    }
    problems.push("fotos da página do produto não puderam ser baixadas");
  } catch (error) {
    problems.push(error.message);
  }

  // 3) mesma coisa com navegador de verdade
  try {
    const fetched = await fetchViaBrowser(item.link);
    return { ...fetched, how: "foto atual da página do produto, via navegador" };
  } catch (error) {
    problems.push(error.message);
  }

  return { error: problems.join(" → ") };
}

/* ---------- leitura do gifts-data.ts ---------- */

function parseGifts(lines) {
  const found = [];
  const links = new Map();
  let currentId = null;
  let currentName = "";

  lines.forEach((line, index) => {
    const idMatch = line.match(/^\s*id:\s*(\d+)\s*,/);
    if (idMatch) {
      currentId = Number(idMatch[1]);
      currentName = "";
      return;
    }

    const nameMatch = line.match(/^\s*name:\s*"((?:[^"\\]|\\.)*)"/);
    if (nameMatch) {
      currentName = nameMatch[1];
      return;
    }

    const linkMatch = line.match(/^\s*link:\s*"([^"]*)"/);
    if (linkMatch && currentId !== null) {
      if (linkMatch[1].trim()) links.set(currentId, linkMatch[1].trim());
      return;
    }

    const imageMatch = line.match(/^(\s*image:\s*)"(https?:\/\/[^"]+)"([\s\S]*)$/);
    if (imageMatch && currentId !== null) {
      found.push({
        index,
        id: currentId,
        name: currentName,
        url: imageMatch[2],
        prefix: imageMatch[1],
        suffix: imageMatch[3],
      });
    }
  });

  return found.map((item) => ({ ...item, link: links.get(item.id) }));
}

async function runPool(items, worker, limit) {
  const queue = [...items];
  const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      await worker(item);
    }
  });
  await Promise.all(runners);
}

/* ---------- principal ---------- */

let lastWriteAt = 0;

async function run({ quiet = false } = {}) {
  const raw = await readFile(DATA_FILE, "utf8");
  const lines = raw.split("\n");
  const remote = parseGifts(lines);

  if (remote.length === 0) {
    if (!quiet) console.log("Imagens dos presentes: tudo já está salvo localmente. ✔");
    return;
  }

  // mesma URL usada em mais de um presente: baixa uma vez só
  const uniqueUrls = new Map();
  for (const item of remote) if (!uniqueUrls.has(item.url)) uniqueUrls.set(item.url, item);

  console.log(
    `${remote.length} imagens remotas (${uniqueUrls.size} URLs diferentes) em ${path.relative(ROOT, DATA_FILE)}`,
  );

  if (DRY_RUN) {
    for (const item of uniqueUrls.values()) console.log(`  #${item.id}  ${item.url}`);
    console.log("\n--dry-run: nada foi baixado nem alterado.");
    return;
  }

  try {
    await mkdir(OUT_DIR, { recursive: true });
    const existingFiles = await readdir(OUT_DIR);

    const results = new Map(); // url -> { file } | { error }
    let done = 0;

    await runPool(
      [...uniqueUrls.values()],
      async (item) => {
        const base = `${item.id}-${slugify(item.name)}`;

        try {
          // se já baixou numa execução anterior, reaproveita
          let file = existingFiles.find((f) => f.startsWith(`${base}.`));
          let how = "";

          if (!file) {
            const result = await downloadForGift(item);
            if (result.error) throw new Error(result.error);

            file = `${base}.${result.ext}`;
            how = result.how === "direto" ? "" : `  (${result.how})`;
            await writeFile(path.join(OUT_DIR, file), result.buf);
          }

          results.set(item.url, { file });
          console.log(`  [${++done}/${uniqueUrls.size}] ✔ #${item.id} → ${PUBLIC_PREFIX}/${file}${how}`);
        } catch (error) {
          results.set(item.url, { error: error.message });
          console.log(`  [${++done}/${uniqueUrls.size}] ✘ #${item.id} ${error.message}`);
        }
      },
      CONCURRENCY,
    );

    /* reescreve o gifts-data.ts só para o que deu certo */
    const manifest = [];
    const failures = [];

    for (const item of remote) {
      const result = results.get(item.url);

      if (result?.file) {
        const localPath = `${PUBLIC_PREFIX}/${result.file}`;
        lines[item.index] = `${item.prefix}"${localPath}"${item.suffix}`;
        manifest.push({ id: item.id, name: item.name, source: item.url, file: localPath });
      } else {
        failures.push({ ...item, reason: result?.error ?? "erro desconhecido" });
      }
    }

    if (manifest.length) {
      lastWriteAt = Date.now();
      await writeFile(DATA_FILE, lines.join("\n"), "utf8");

      let previous = [];
      try {
        previous = JSON.parse(await readFile(MANIFEST_FILE, "utf8"));
      } catch {
        /* primeira execução */
      }
      const byId = new Map(previous.map((m) => [m.id, m]));
      for (const m of manifest) byId.set(m.id, { ...m, downloadedAt: new Date().toISOString() });
      await mkdir(path.dirname(MANIFEST_FILE), { recursive: true });
      await writeFile(MANIFEST_FILE, JSON.stringify([...byId.values()], null, 2) + "\n", "utf8");
    }

    console.log(`\n${manifest.length} presentes agora usam imagem local.${manifest.length ? " ✔" : ""}`);

    if (failures.length) {
      if (quiet) {
        // no modo vigia, uma linha só (a lista completa sai com: npm run imagens)
        const ids = failures.map((f) => `#${f.id}`).join(", ");
        console.log(`${failures.length} sem baixar (${ids}). Rode "npm run imagens" para ver o motivo.`);
      } else {
        console.log(`\n${failures.length} não puderam ser baixados (continuam com o link da loja):`);
        for (const f of failures) {
          console.log(`  #${f.id} ${f.name}\n     ${f.reason}\n     ${f.url}`);
        }
        console.log(
          `\nPara esses: salve a foto manualmente em ${path.relative(ROOT, OUT_DIR)}/ e troque o image: em gifts-data.ts por "${PUBLIC_PREFIX}/nome-do-arquivo.jpg".`,
        );
      }
      if (!LENIENT) process.exitCode = 1;
    }
  } finally {
    await closeBrowser();
  }
}

function startWatching() {
  const dir = path.dirname(DATA_FILE);
  const fileName = path.basename(DATA_FILE);
  let timer = null;
  let running = false;
  let again = false;

  const trigger = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          await run({ quiet: true });
        } while (again);
      } catch (error) {
        console.error("Imagens dos presentes: erro ao processar:", error.message);
      } finally {
        running = false;
      }
    }, 800);
  };

  // observa a pasta (e não o arquivo) porque alguns editores salvam trocando o arquivo
  fsWatch(dir, (_event, changed) => {
    if (changed !== fileName) return;
    if (Date.now() - lastWriteAt < 1500) return; // foi o próprio script que escreveu
    trigger();
  });

  console.log(`Vigiando ${path.relative(ROOT, DATA_FILE)}: presente novo = foto baixada automaticamente.`);
}

try {
  if (!(WATCH && SKIP_INITIAL)) await run({ quiet: WATCH });
  if (WATCH) startWatching();
} catch (error) {
  console.error("Imagens dos presentes: erro inesperado:", error);
  if (!LENIENT) process.exit(1);
}
