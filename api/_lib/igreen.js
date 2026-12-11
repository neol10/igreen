const BASE_URLS = {
  dev: "https://dev-api-igreen-partner.igreenenergy.com.br/api/v1",
  prod: "https://api-igreen-partner.igreenenergy.com.br/api/v1",
};

function getIgreenEnv() {
  const env = (process.env.IGREEN_ENV || "dev").toLowerCase();
  return env === "prod" ? "prod" : "dev";
}

function getIgreenConfig() {
  const env = getIgreenEnv();
  const token =
    env === "prod" ? process.env.IGREEN_PROD_TOKEN : process.env.IGREEN_DEV_TOKEN;
  return {
    env,
    baseUrl: BASE_URLS[env],
    token: token || "",
  };
}

function isDevEnv() {
  return getIgreenEnv() === "dev";
}

function mapIgreenError(status, payload) {
  const code = payload?.error?.code || "";
  const msg = String(payload?.error?.message || "").toLowerCase();

  if (status === 401 || status === 403) {
    return "Serviço temporariamente indisponível. Tente novamente em instantes.";
  }
  if (status === 429) {
    return "Muitas tentativas seguidas. Aguarde alguns segundos e tente novamente.";
  }
  if (code === "DUPLICATE_REGISTRATION" || msg.includes("já cadastrad") || msg.includes("duplic")) {
    return "Essa conta, e-mail ou telefone já possui um cadastro em andamento.";
  }
  if (code === "LINKED_TO_OTHER_CONSULTANT") {
    return "Esse documento já está vinculado a outro licenciado.";
  }
  if (code === "CONSULTANT_CONTACT_CONFLICT") {
    return "O telefone ou e-mail informado está em conflito com outro cadastro.";
  }
  if (code === "INVALID_CODE") {
    return "Código inválido. Confira os 6 dígitos enviados no seu WhatsApp.";
  }
  if (code === "TOO_MANY_ATTEMPTS") {
    return "Muitas tentativas incorretas. Solicite um novo código e tente novamente.";
  }
  if (code === "CODE_EXPIRED" || code === "CODE_INACTIVE") {
    return "Esse código expirou. Clique em reenviar código para receber um novo.";
  }
  if (code === "CODE_ALREADY_USED") {
    return "Esse código já foi utilizado.";
  }
  if (status === 404) {
    return "Informação não encontrada. Confira os dados digitados.";
  }
  if (status === 400 || status === 422 || code === "VALIDATION_ERROR" || code === "BUSINESS_RULE_VIOLATION") {
    if (msg.includes("cpf")) return "Confira o CPF informado e tente novamente.";
    if (msg.includes("cnpj")) return "Confira o CNPJ informado e tente novamente.";
    if (msg.includes("cep")) return "Confira o CEP informado e tente novamente.";
    if (msg.includes("consum") || msg.includes("kwh")) return "Confira o consumo médio informado para a distribuidora selecionada.";
    if (msg.includes("email")) return "Confira o e-mail informado e tente novamente.";
    if (msg.includes("phone") || msg.includes("telefone") || msg.includes("celular")) return "Confira o número de celular com DDD e tente novamente.";
    if (msg.includes("birth") || msg.includes("nasc") || /\bidade\b/.test(msg) || msg.includes("18 anos")) return "O titular precisa ter 18 anos ou mais.";
    if (msg.includes("install") || msg.includes("instala")) return "Confira o número da instalação da sua fatura.";
    return "Alguns dados precisam de revisão. Confira os campos e tente novamente.";
  }
  return "Não foi possível concluir agora. Tente novamente em alguns instantes.";
}

async function igreenFetch(path, options = {}) {
  const {
    method = "GET",
    body,
    headers = {},
    timeoutMs = 25000,
    retries = method === "GET" ? 1 : 0,
  } = options;

  const { env, baseUrl, token } = getIgreenConfig();
  if (!token) {
    console.error("[igreen] Missing API token for env:", env);
    return {
      ok: false,
      status: 500,
      requestId: null,
      userMessage: "Configuração do serviço pendente. Tente novamente mais tarde.",
      payload: null,
    };
  }

  const url = `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
  const reqHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (compatible; ConexaoGreen/1.0)",
    ...headers,
  };

  let attempt = 0;
  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: reqHeaders,
        body,
        signal: controller.signal,
      });
      clearTimeout(timer);

      const contentType = res.headers.get("content-type") || "";
      let payload = null;
      if (contentType.includes("application/json")) {
        payload = await res.json().catch(() => null);
      } else {
        const txt = await res.text().catch(() => "");
        payload = txt ? { raw: txt.slice(0, 200) } : null;
      }

      const requestId = payload?.meta?.requestId || res.headers.get("x-request-id") || null;

      if (!res.ok) {
        const isCloudflare = !contentType.includes("application/json") && String(payload?.raw || "").includes("Cloudflare");
        console.warn("[igreen] API error", {
          env,
          method,
          path: path.split("?")[0],
          status: res.status,
          isCloudflare,
          code: payload?.error?.code || null,
          requestId,
        });

        if (attempt < retries && res.status >= 502 && res.status <= 504) {
          attempt += 1;
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }

        return {
          ok: false,
          status: res.status,
          requestId,
          userMessage: mapIgreenError(res.status, payload),
          payload,
        };
      }

      return {
        ok: true,
        status: res.status,
        requestId,
        userMessage: null,
        payload,
      };
    } catch (err) {
      clearTimeout(timer);
      const isTimeout = err?.name === "AbortError";
      console.warn("[igreen] Network/timeout error", {
        env,
        method,
        path: path.split("?")[0],
        timeout: isTimeout,
        attempt,
      });
      if (attempt < retries) {
        attempt += 1;
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      return {
        ok: false,
        status: isTimeout ? 504 : 502,
        requestId: null,
        userMessage: isTimeout
          ? "O sistema demorou para responder. Tente novamente em instantes."
          : "Falha de comunicação com o sistema. Tente novamente em instantes.",
        payload: null,
      };
    }
  }
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

module.exports = {
  igreenFetch,
  isDevEnv,
  mapIgreenError,
  sendJson,
};
