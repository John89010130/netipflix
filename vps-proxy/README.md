# Netipflix Stream Proxy (VPS AlmaLinux)

Proxy HTTPS dedicado para o **Netipflix**, projetado para rodar na mesma VPS do **MagicRoute** (`vps10647`, AlmaLinux + `pm2` + Nginx) sem conflito de porta (`3002`).

## O que ele resolve
- Converte streams `http://` (TV ao vivo, filmes, séries e capas) para `https://stream.startapp.net.br/?url=...`.
- **Reescreve playlists HLS (`.m3u8`)** automaticamente (segmentos, sub-playlists e chaves `URI="..."`), evitando bloqueio de conteúdo misto no navegador.
- Mantém streaming direto sem buffering (`proxy_buffering off` + `X-Accel-Buffering: no`) e encerra a conexão no servidor IPTV quando o cliente fecha o player.
- Suporta `Range` (avançar/voltar em filmes `.mp4`/`.mkv`) e evita `Range` em canais `.ts` ao vivo.
- **CORS restrito** apenas a `https://netipflix.startapp.net.br` e `localhost`.
- **Proteção anti-SSRF**: bloqueia protocolos inválidos, `localhost`, IPs privados e metadata de nuvem (inclusive em redirecionamentos).

## 1. DNS (Cloudflare / Registro do domínio)
Crie um registro **A**:
- **Nome:** `stream`
- **IPv4:** mesmo IP da VPS do MagicRoute
- **Status do proxy na Cloudflare:** **Somente DNS (nuvem cinza)** — *muito importante para não passar tráfego pesado de vídeo pela Cloudflare e evitar erro de limite/ToS.*

## 2. Subir o proxy na VPS
Use o comando em 1 única linha enviado no deploy (ele cria `/opt/netipflix-proxy`, instala `express`, configura o Nginx e inicia no `pm2` sem mexer no MagicRoute).

## 3. Ativar HTTPS (Let's Encrypt)
Com o DNS propagado:
```bash
certbot --nginx -d stream.startapp.net.br
```

## 4. Testar
```bash
curl -s https://stream.startapp.net.br/health && echo ""
```
Retorno esperado: `{"ok":true,"service":"netipflix-stream-proxy",...}`.
