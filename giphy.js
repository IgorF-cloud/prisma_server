// AVATAR PELO GIPHY (2026-12-17, app 1.7 / servidor 1.2)
//
// O app e o site buscam GIFs e stickers no Giphy pra usar como avatar. A
// chave da API fica SÓ aqui (GIPHY_API_KEY no .env): os repositórios são
// públicos, e uma chave dentro do app seria de todo mundo. Sem a chave, o
// `GET /giphy/status` responde `enabled: false` e os clientes escondem a
// opção — nada quebra.
//
// Três rotas, todas atrás do login:
//
//   GET /giphy/status                       a opção existe?
//   GET /giphy/search?q=&type=&offset=      busca (ou "em alta", sem q)
//   GET /giphy/file/:type/:id               o GIF escolhido, em bytes
//
// A busca devolve só o que a grade precisa (as miniaturas vêm direto da
// CDN do Giphy, que manda CORS aberto). O ARQUIVO do escolhido passa por
// aqui: o cliente precisa dos bytes pra recortar e reduzir o avatar (ver
// avatarGif.ts), e baixar por aqui não depende de CORS de ninguém. Ele é
// pedido pelo ID, nunca por uma URL vinda do cliente — o servidor só
// busca no próprio Giphy, então a rota não vira um proxy aberto.
//
// Classificação `pg-13` (decisão do usuário): sem conteúdo adulto.
//
// Cache em memória: a chave gratuita do Giphy tem limite de chamadas por
// hora, e o "em alta" é a mesma resposta pra todo mundo.

const rateLimit = require("express-rate-limit");

const API_BASE = "https://api.giphy.com/v1";
const RATING = "pg-13";
const PAGE_SIZE = 30;
const TYPES = ["gifs", "stickers"];
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 300;
// O maior GIF que o servidor aceita repassar. A versão pedida
// (`fixed_height`, 200px de altura) costuma ter centenas de kB; o teto é
// só pra uma resposta estranha não encher a memória.
const MAX_FILE_BYTES = 15 * 1024 * 1024;

const searchCache = new Map(); // chave -> { at, body }

function apiKey() {
  return (process.env.GIPHY_API_KEY || "").trim();
}

function cacheGet(key) {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return hit.body;
}

function cacheSet(key, body) {
  // Map guarda a ordem de inserção: o primeiro é o mais velho.
  if (searchCache.size >= SEARCH_CACHE_MAX) {
    searchCache.delete(searchCache.keys().next().value);
  }
  searchCache.set(key, { at: Date.now(), body });
}

// Só o que a grade usa. `preview` é uma versão pequena e animada (WebP
// quando existe — bem mais leve que o GIF), com as dimensões pra grade
// reservar o espaço antes de a imagem chegar.
function toItem(gif) {
  const images = gif.images || {};
  const small = images.fixed_width || images.fixed_width_downsampled || images.original || {};
  const still = images.fixed_width_still || {};
  return {
    id: gif.id,
    title: gif.title || "",
    width: Number(small.width) || 200,
    height: Number(small.height) || 200,
    preview: small.webp || small.url || "",
    still: still.url || "",
  };
}

function setupGiphyRoutes({ app, requireAuth }) {
  // Por pessoa, não por IP (todo mundo atrás do mesmo NAT dividiria o
  // balde). Folgado pra quem digita e rola a grade, curto pra um script.
  const searchLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `giphy:${req.userId}`,
    message: { error: "Muitas buscas seguidas. Espere um pouco e tente de novo." },
  });

  app.get("/giphy/status", requireAuth, (req, res) => {
    res.json({ enabled: Boolean(apiKey()) });
  });

  app.get("/giphy/search", requireAuth, searchLimiter, async (req, res) => {
    const key = apiKey();
    if (!key) return res.status(503).json({ error: "A busca no Giphy não está disponível." });

    const type = TYPES.includes(req.query.type) ? req.query.type : "gifs";
    const q = String(req.query.q ?? "").trim().slice(0, 50);
    const offset = Math.min(Math.max(Number.parseInt(req.query.offset, 10) || 0, 0), 4999);

    const cacheKey = `${type}|${q.toLowerCase()}|${offset}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json(cached);

    const params = new URLSearchParams({
      api_key: key,
      limit: String(PAGE_SIZE),
      offset: String(offset),
      rating: RATING,
      bundle: "messaging_non_clips",
    });
    if (q) {
      params.set("q", q);
      params.set("lang", "pt");
    }
    const url = `${API_BASE}/${type}/${q ? "search" : "trending"}?${params}`;

    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) {
        console.error(`[giphy] busca respondeu ${response.status}`);
        const status = response.status === 429 ? 429 : 502;
        return res.status(status).json({
          error:
            status === 429
              ? "O Giphy está recebendo buscas demais agora. Tente de novo em alguns minutos."
              : "O Giphy não respondeu. Tente de novo.",
        });
      }
      const data = await response.json();
      const items = (data.data || []).map(toItem).filter((item) => item.id && item.preview);
      const pagination = data.pagination || {};
      const body = {
        items,
        nextOffset: offset + (Number(pagination.count) || items.length),
        hasMore:
          items.length > 0 &&
          offset + (Number(pagination.count) || items.length) < (Number(pagination.total_count) || 0),
      };
      cacheSet(cacheKey, body);
      res.json(body);
    } catch (err) {
      console.error("[giphy] erro na busca:", err);
      res.status(502).json({ error: "O Giphy não respondeu. Tente de novo." });
    }
  });

  app.get("/giphy/file/:type/:id", requireAuth, searchLimiter, async (req, res) => {
    const key = apiKey();
    if (!key) return res.status(503).json({ error: "A busca no Giphy não está disponível." });

    const { type, id } = req.params;
    // O id do Giphy é alfanumérico; qualquer outra coisa nem sai daqui.
    if (!TYPES.includes(type) || !/^[A-Za-z0-9]{1,40}$/.test(id)) {
      return res.status(400).json({ error: "GIF inválido." });
    }

    try {
      const meta = await fetch(
        `${API_BASE}/gifs/${id}?${new URLSearchParams({ api_key: key, rating: RATING })}`,
        { signal: AbortSignal.timeout(8000) },
      );
      if (!meta.ok) {
        return res.status(meta.status === 404 ? 404 : 502).json({ error: "GIF não encontrado." });
      }
      const images = (await meta.json()).data?.images || {};
      // 200px de altura: sobra pro avatar (128px) e fica leve. Os outros
      // são o caminho de volta se essa versão não existir.
      const source = images.fixed_height || images.downsized || images.original;
      const fileUrl = source?.url;
      // Só a CDN do próprio Giphy — o que vier fora disso não é baixado.
      if (!fileUrl || !/^https:\/\/media\d*\.giphy\.com\//.test(fileUrl)) {
        return res.status(502).json({ error: "Não foi possível baixar esse GIF." });
      }

      const file = await fetch(fileUrl, { signal: AbortSignal.timeout(15000) });
      if (!file.ok) return res.status(502).json({ error: "Não foi possível baixar esse GIF." });
      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.length > MAX_FILE_BYTES) {
        return res.status(413).json({ error: "Esse GIF é grande demais." });
      }
      res.set("Content-Type", "image/gif");
      res.set("Cache-Control", "private, max-age=3600");
      res.send(bytes);
    } catch (err) {
      console.error("[giphy] erro ao baixar o GIF:", err);
      res.status(502).json({ error: "Não foi possível baixar esse GIF." });
    }
  });
}

module.exports = { setupGiphyRoutes };
