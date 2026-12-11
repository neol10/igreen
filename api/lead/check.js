const { igreenFetch, isDevEnv, sendJson } = require("../_lib/igreen");
const { getPaths, readBlobJson, finalizeIdentityClaim } = require("../_lib/registry");

function digits(v) {
  return String(v || "").replace(/\D/g, "");
}

function validCPF(v) {
  const d = digits(v);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  const calc = (len) => {
    let sum = 0;
    for (let i = 0; i < len; i += 1) sum += parseInt(d[i], 10) * (len + 1 - i);
    const mod = (sum * 10) % 11;
    return mod === 10 ? 0 : mod;
  };
  return calc(9) === parseInt(d[9], 10) && calc(10) === parseInt(d[10], 10);
}

function validCNPJ(v) {
  const d = digits(v);
  if (d.length !== 14 || /^(\d)\1{13}$/.test(d)) return false;
  const calc = (len) => {
    let sum = 0;
    let pos = len - 7;
    for (let i = len; i >= 1; i -= 1) {
      sum += parseInt(d[len - i], 10) * pos;
      pos -= 1;
      if (pos < 2) pos = 9;
    }
    const mod = sum % 11;
    return mod < 2 ? 0 : 11 - mod;
  };
  return calc(12) === parseInt(d[12], 10) && calc(13) === parseInt(d[13], 10);
}

function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

async function buildResumeState(customerId) {
  let nextStep = "verify_code";
  let signatureUrl = null;
  let devCode = null;
  const [connRes, verRes, sigRes] = await Promise.all([
    igreenFetch(`/connection/${customerId}`, { method: "GET", timeoutMs: 12000, retries: 0 }),
    igreenFetch(`/connection/${customerId}/verification-status`, { method: "GET", timeoutMs: 12000, retries: 0 }),
    igreenFetch(`/connection/${customerId}/signature-status`, { method: "GET", timeoutMs: 12000, retries: 0 }),
  ]);
  const conn = connRes.ok ? connRes.payload?.data : null;
  const verStatus = verRes.ok ? verRes.payload?.data?.status : null;
  const sigCustomer = sigRes.ok ? sigRes.payload?.data?.customer?.status : null;

  if (sigCustomer === "ASSINADO") nextStep = "completed";
  else if (verStatus === "used" || conn?.signatureLink) nextStep = "sign";
  signatureUrl = conn?.signatureLink || null;

  if (nextStep === "verify_code" && isDevEnv() && process.env.IGREEN_ENV !== "prod") {
    const codeRes = await igreenFetch(`/connection/${customerId}/verification-code`, {
      method: "GET",
      timeoutMs: 10000,
      retries: 0,
    });
    if (codeRes.ok && codeRes.payload?.data?.code) devCode = String(codeRes.payload.data.code);
  }
  return { nextStep, signatureUrl, devCode };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return sendJson(res, 405, { ok: false, error: "Método não permitido." });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { ok: false, error: "Dados inválidos." });
  }

  const accountType = String(body?.accountType || "PF").toUpperCase() === "PJ" ? "PJ" : "PF";
  const docDigits = digits(body?.document);
  const email = String(body?.email || "").trim();
  const installationNumber = String(body?.installationNumber || "").trim();
  const powerCompany = String(body?.powerCompany || "").trim();
  const state = String(body?.state || "").trim().toUpperCase();

  if (docDigits) {
    if (accountType === "PF" && !validCPF(docDigits)) {
      return sendJson(res, 400, { ok: false, error: "Confira o CPF informado." });
    }
    if (accountType === "PJ" && !validCNPJ(docDigits)) {
      return sendJson(res, 400, { ok: false, error: "Confira o CNPJ informado." });
    }
  }

  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : "";
  const paths = getPaths({
    documentDigits: docDigits,
    email: validEmail,
    installationNumber,
    powerCompany,
    state,
  });

  try {
    // 1. Se chave de identidade completa (doc + instalação + distribuidora + UF)
    if (paths.identityPath) {
      const existingId = await readBlobJson(paths.identityPath);
      if (existingId?.state === "created" && existingId.customerId) {
        const resume = await buildResumeState(existingId.customerId);
        return sendJson(res, 200, {
          ok: true,
          blocked: false,
          existing: true,
          customerId: existingId.customerId,
          nextStep: resume.nextStep,
          signatureUrl: resume.signatureUrl,
          ...(resume.devCode ? { devCode: resume.devCode } : {}),
          message: "Você já começou seu cadastro. Vamos continuar de onde você parou, sem precisar preencher tudo de novo.",
        });
      }
      if (existingId?.state === "creating") {
        return sendJson(res, 200, {
          ok: true,
          blocked: true,
          pending: true,
          message: "Estamos confirmando seu cadastro. Aguarde alguns segundos.",
        });
      }
    }

    // 2. Checa conflito de instalação (mesma instalação, CPF diferente)
    if (paths.instPath) {
      const instRec = await readBlobJson(paths.instPath);
      if (instRec && paths.docHash && instRec.docHash && instRec.docHash !== paths.docHash) {
        return sendJson(res, 200, {
          ok: true,
          blocked: true,
          conflict: "installation",
          message:
            "Esta unidade consumidora já está cadastrada com outro CPF/CNPJ. Não é possível criar outro cadastro. Entre em contato com nosso atendimento para resolver.",
        });
      }
      // Mesmo se não veio docDigits ainda, verifica se instalação já existe na iGreen
      if (installationNumber && powerCompany && state) {
        const connCheck = await igreenFetch(
          `/connection/check?installationNumber=${encodeURIComponent(digits(installationNumber))}&powerCompany=${encodeURIComponent(powerCompany)}&state=${encodeURIComponent(state)}`,
          { method: "GET", timeoutMs: 12000, retries: 1 }
        );
        if (connCheck.ok && connCheck.payload?.data?.exists && connCheck.payload?.data?.customerId) {
          const cid = connCheck.payload.data.customerId;
          if (paths.identityPath) {
            await finalizeIdentityClaim(paths, {
              customerId: cid,
              accountType,
              status: connCheck.payload.data.status || "CREATED",
            });
            const resume = await buildResumeState(cid);
            return sendJson(res, 200, {
              ok: true,
              blocked: false,
              existing: true,
              customerId: cid,
              nextStep: resume.nextStep,
              signatureUrl: resume.signatureUrl,
              ...(resume.devCode ? { devCode: resume.devCode } : {}),
              message: "Você já começou seu cadastro. Vamos continuar de onde você parou, sem precisar preencher tudo de novo.",
            });
          }
          return sendJson(res, 200, {
            ok: true,
            blocked: true,
            conflict: "installation",
            message: "Esta unidade consumidora já possui um cadastro em andamento. Se precisar de ajuda, fale com a gente.",
          });
        }
      }
    }

    // 3. Checa conflito de e-mail (mesmo e-mail, CPF diferente)
    if (paths.emailPath) {
      const emailRec = await readBlobJson(paths.emailPath);
      if (emailRec && (!paths.docHash || (emailRec.docHash && emailRec.docHash !== paths.docHash))) {
        return sendJson(res, 200, {
          ok: true,
          blocked: true,
          conflict: "email",
          message: "Esse e-mail já está em uso em outro cadastro. Informe outro e-mail ou fale com a gente para resolver.",
        });
      }
    }

    // 4. Se apenas documento veio na Etapa 1: checa se já tem cadastro (outro imóvel vs mesmo imóvel)
    if (paths.docPath && !paths.identityPath) {
      const docRec = await readBlobJson(paths.docPath);
      if (docRec && docRec.customerId) {
        return sendJson(res, 200, {
          ok: true,
          blocked: false,
          docHasPrevious: true,
          message:
            "Encontramos um cadastro iniciado com este documento. Se for para outra instalação/imóvel, você poderá confirmar na próxima etapa; se for a mesma instalação, continuaremos de onde você parou.",
        });
      }
    }
  } catch (err) {
    console.warn("[registry] check error:", err?.message || "unknown");
  }

  // 5. Checagens na API iGreen (outro licenciado / conflito de e-mail)
  if (docDigits) {
    const checkConsultant = await igreenFetch(
      `/customers/check-consultant?document=${encodeURIComponent(docDigits)}`,
      { method: "GET", timeoutMs: 15000, retries: 1 }
    );
    if (checkConsultant.ok && checkConsultant.payload?.data?.exists === true) {
      return sendJson(res, 200, {
        ok: true,
        blocked: true,
        conflict: "other_consultant",
        message:
          accountType === "PJ"
            ? "Esse CNPJ já possui um cadastro vinculado a outro licenciado. Não é possível criar um novo por aqui."
            : "Esse CPF já possui um cadastro vinculado a outro licenciado. Não é possível criar um novo por aqui.",
      });
    }
  }

  if (docDigits && validEmail) {
    const checkDocForEmail =
      accountType === "PJ" && validCPF(body?.responsibleCpf) ? digits(body.responsibleCpf) : docDigits;
    const checkCustomer = await igreenFetch(
      `/customer/check?document=${encodeURIComponent(checkDocForEmail)}&email=${encodeURIComponent(validEmail)}`,
      { method: "GET", timeoutMs: 15000, retries: 1 }
    );
    if (checkCustomer.ok && checkCustomer.payload?.data?.exists === true) {
      return sendJson(res, 200, {
        ok: true,
        blocked: true,
        conflict: "email",
        message: "Esse e-mail já está em uso em outro cadastro. Informe outro e-mail para continuar.",
      });
    }
  }

  return sendJson(res, 200, {
    ok: true,
    blocked: false,
  });
};
