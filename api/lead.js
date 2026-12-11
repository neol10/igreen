const crypto = require("crypto");
const { igreenFetch, isDevEnv, sendJson } = require("./_lib/igreen");
const {
  getPaths,
  readBlobJson,
  acquireIdentityClaim,
  finalizeIdentityClaim,
  releaseIdentityClaim,
} = require("./_lib/registry");

function digits(v) {
  return String(v || "").replace(/\D/g, "");
}

function maskDoc(v) {
  const d = digits(v);
  if (d.length === 11) return `***.${d.slice(3, 6)}.${d.slice(6, 9)}-**`;
  if (d.length === 14) return `**.${d.slice(2, 5)}.${d.slice(5, 8)}/****-**`;
  return "***";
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

function isAdult(birthDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(birthDate || ""))) return false;
  const d = new Date(`${birthDate}T00:00:00`);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  const age =
    now.getFullYear() -
    d.getFullYear() -
    (now < new Date(now.getFullYear(), d.getMonth(), d.getDate()) ? 1 : 0);
  return age >= 18 && age <= 120;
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

function auditLog({ idempotencyKey, result, customerId, docDigits, identityHash, attribution, requestId }) {
  console.info(
    JSON.stringify({
      audit: "lead_attempt",
      timestamp: new Date().toISOString(),
      idempotencyKey,
      result,
      customerId: customerId || null,
      docMasked: maskDoc(docDigits),
      identityHash: identityHash ? identityHash.slice(0, 12) : null,
      requestId: requestId || null,
      click_id: attribution?.click_id || null,
      utm_source: attribution?.utm_source || null,
    })
  );
}

async function getResumeInfo(customerId) {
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
    return sendJson(res, 400, { ok: false, error: "Dados inválidos enviados ao servidor." });
  }

  const accountType = String(body?.accountType || "PF").toUpperCase() === "PJ" ? "PJ" : "PF";
  const d = body?.data || {};
  const idsol = parseInt(String(body?.idsolcontratovalidacao || d.idsolcontratovalidacao || ""), 10);
  const idempotencyKey = String(body?.idempotencyKey || crypto.randomUUID()).slice(0, 80);
  const confirmOtherInstallation = Boolean(body?.confirmOtherInstallation);
  const simulateTimeout = Boolean(body?.simulateTimeout) && isDevEnv() && process.env.IGREEN_ENV !== "prod";

  const cpfDigits = digits(d.cpf);
  const cnpjDigits = digits(d.cnpj);
  const companyName = String(d.companyName || "").trim();
  const companyFantasyName = String(d.companyFantasyName || "").trim();
  const cepDigits = digits(d.cep);
  const phoneDigits = digits(d.phone);
  const email = String(d.email || "").trim();
  const name = String(d.name || "").trim();
  const birthDate = String(d.birthDate || "").trim();
  const state = String(d.state || "").trim().toUpperCase();
  const powerCompany = String(d.powerCompany || "").trim();
  const installationNumber = String(d.installationNumber || "").trim();
  const averageConsumption = Number(d.averageConsumption);
  const energyBoxType = String(d.energyBoxType || "").trim();
  const address = String(d.address || "").trim();
  const number = String(d.number || "").trim();
  const neighborhood = String(d.neighborhood || "").trim();
  const city = String(d.city || "").trim();
  const primaryDoc = accountType === "PJ" ? cnpjDigits : cpfDigits;

  if (!Number.isInteger(idsol) || idsol <= 0) {
    return sendJson(res, 400, { ok: false, error: "Envie sua fatura e documento antes de concluir." });
  }
  if (accountType === "PJ") {
    if (!validCNPJ(cnpjDigits)) return sendJson(res, 400, { ok: false, error: "Confira o CNPJ informado." });
    if (companyName.length < 3) return sendJson(res, 400, { ok: false, error: "Informe a razão social da empresa." });
  }
  if (!validCPF(cpfDigits)) return sendJson(res, 400, { ok: false, error: "Confira o CPF informado." });
  if (name.length < 5 || name.split(/\s+/).length < 2) {
    return sendJson(res, 400, { ok: false, error: "Informe o nome completo do titular, igual ao documento." });
  }
  if (!isAdult(birthDate)) return sendJson(res, 400, { ok: false, error: "O titular precisa ter 18 anos ou mais." });
  if (phoneDigits.length !== 10 && phoneDigits.length !== 11) {
    return sendJson(res, 400, { ok: false, error: "Informe um celular válido com DDD." });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return sendJson(res, 400, { ok: false, error: "Informe um e-mail válido." });
  }
  if (!/^[A-Z]{2}$/.test(state) || cepDigits.length !== 8 || !address || !number || !neighborhood || !city) {
    return sendJson(res, 400, { ok: false, error: "Preencha todos os campos de endereço obrigatórios." });
  }
  if (!powerCompany || !installationNumber || !(averageConsumption > 0)) {
    return sendJson(res, 400, { ok: false, error: "Confira distribuidora, número da instalação e consumo médio." });
  }
  if (!["Monofásico", "Bifásico", "Trifásico"].includes(energyBoxType)) {
    return sendJson(res, 400, { ok: false, error: "Selecione o tipo de caixa de energia." });
  }

  const paths = getPaths({
    documentDigits: primaryDoc,
    email,
    installationNumber,
    powerCompany,
    state,
  });

  // 1. Consulta nosso registro pela chave de identidade
  try {
    const existingId = await readBlobJson(paths.identityPath);
    if (existingId?.state === "created" && existingId.customerId) {
      const resume = await getResumeInfo(existingId.customerId);
      auditLog({
        idempotencyKey,
        result: "already_exists",
        customerId: existingId.customerId,
        docDigits: primaryDoc,
        identityHash: paths.identityHash,
        attribution: body?.attribution,
      });
      return sendJson(res, 200, {
        ok: true,
        resumed: true,
        customerId: existingId.customerId,
        idempotencyKey,
        nextStep: resume.nextStep,
        signatureUrl: resume.signatureUrl,
        ...(resume.devCode ? { devCode: resume.devCode } : {}),
        message: "Você já começou seu cadastro. Vamos continuar de onde você parou, sem precisar preencher tudo de novo.",
      });
    }

    // Conflitos: mesma instalação com outro CPF | mesmo e-mail com outro CPF | mesmo CPF com outra instalação
    const [instRec, emailRec, docRec] = await Promise.all([
      readBlobJson(paths.instPath),
      readBlobJson(paths.emailPath),
      readBlobJson(paths.docPath),
    ]);

    if (instRec && instRec.docHash && instRec.docHash !== paths.docHash) {
      auditLog({ idempotencyKey, result: "conflict_installation", docDigits: primaryDoc, identityHash: paths.identityHash });
      return sendJson(res, 409, {
        ok: false,
        code: "INSTALLATION_CONFLICT",
        error: "Esta unidade consumidora já está cadastrada com outro CPF/CNPJ. Entre em contato com nosso atendimento para resolver.",
      });
    }

    if (emailRec && emailRec.docHash && emailRec.docHash !== paths.docHash) {
      auditLog({ idempotencyKey, result: "conflict_email", docDigits: primaryDoc, identityHash: paths.identityHash });
      return sendJson(res, 409, {
        ok: false,
        code: "EMAIL_CONFLICT",
        error: "Esse e-mail já está vinculado a outro CPF/CNPJ. Informe outro e-mail para continuar.",
      });
    }

    if (docRec && docRec.identityHash && docRec.identityHash !== paths.identityHash && !confirmOtherInstallation) {
      auditLog({ idempotencyKey, result: "confirm_other_installation", docDigits: primaryDoc, identityHash: paths.identityHash });
      return sendJson(res, 409, {
        ok: false,
        code: "CONFIRM_OTHER_INSTALLATION",
        error: "Você já tem um cadastro com este CPF/CNPJ em outra instalação. Confirme que se trata de outro imóvel para continuar.",
      });
    }
  } catch (err) {
    console.warn("[registry] pre-check error:", err?.message || "unknown");
  }

  // 2. Consulta iGreen antes de criar (GET /connection/check, /customers/check-consultant, /customer/check)
  const instClean = digits(installationNumber);
  const connCheckBefore = await igreenFetch(
    `/connection/check?installationNumber=${encodeURIComponent(instClean)}&powerCompany=${encodeURIComponent(powerCompany)}&state=${encodeURIComponent(state)}`,
    { method: "GET", timeoutMs: 12000, retries: 1 }
  );
  if (connCheckBefore.ok && connCheckBefore.payload?.data?.exists && connCheckBefore.payload?.data?.customerId) {
    const existingCid = connCheckBefore.payload.data.customerId;
    await finalizeIdentityClaim(paths, {
      customerId: existingCid,
      accountType,
      status: connCheckBefore.payload.data.status || "CREATED",
      idempotencyKey,
      stage: "verify_code",
    }).catch(() => {});
    const resume = await getResumeInfo(existingCid);
    auditLog({
      idempotencyKey,
      result: "already_exists_igreen",
      customerId: existingCid,
      docDigits: primaryDoc,
      identityHash: paths.identityHash,
      attribution: body?.attribution,
    });
    return sendJson(res, 200, {
      ok: true,
      resumed: true,
      customerId: existingCid,
      idempotencyKey,
      nextStep: resume.nextStep,
      signatureUrl: resume.signatureUrl,
      ...(resume.devCode ? { devCode: resume.devCode } : {}),
      message: "Você já começou seu cadastro. Vamos continuar de onde você parou, sem precisar preencher tudo de novo.",
    });
  }

  const checkConsultant = await igreenFetch(
    `/customers/check-consultant?document=${encodeURIComponent(primaryDoc)}`,
    { method: "GET", timeoutMs: 12000, retries: 1 }
  );
  if (checkConsultant.ok && checkConsultant.payload?.data?.exists === true) {
    auditLog({ idempotencyKey, result: "conflict_consultant", docDigits: primaryDoc, identityHash: paths.identityHash });
    return sendJson(res, 409, {
      ok: false,
      code: "LINKED_TO_OTHER_CONSULTANT",
      error: "Esse documento já está vinculado a outro licenciado.",
    });
  }

  const checkCustomer = await igreenFetch(
    `/customer/check?document=${encodeURIComponent(cpfDigits)}&email=${encodeURIComponent(email)}`,
    { method: "GET", timeoutMs: 12000, retries: 1 }
  );
  if (checkCustomer.ok && checkCustomer.payload?.data?.exists === true) {
    auditLog({ idempotencyKey, result: "conflict_email_igreen", docDigits: primaryDoc, identityHash: paths.identityHash });
    return sendJson(res, 409, {
      ok: false,
      code: "EMAIL_IN_USE",
      error: "Esse e-mail já possui um cadastro em andamento na iGreen.",
    });
  }

  // 3. Adquire claim atômico no Vercel Blob
  let claim;
  try {
    claim = await acquireIdentityClaim(paths.identityPath, idempotencyKey);
  } catch (err) {
    console.error("[registry] claim error:", err?.message || "unknown");
    return sendJson(res, 503, {
      ok: false,
      error: "Não foi possível confirmar seu envio agora. Tente novamente em instantes.",
    });
  }

  if (claim.existing && claim.existing.customerId) {
    const resume = await getResumeInfo(claim.existing.customerId);
    auditLog({
      idempotencyKey,
      result: "already_exists_race",
      customerId: claim.existing.customerId,
      docDigits: primaryDoc,
      identityHash: paths.identityHash,
      attribution: body?.attribution,
    });
    return sendJson(res, 200, {
      ok: true,
      resumed: true,
      customerId: claim.existing.customerId,
      idempotencyKey,
      nextStep: resume.nextStep,
      signatureUrl: resume.signatureUrl,
      ...(resume.devCode ? { devCode: resume.devCode } : {}),
      message: "Você já começou seu cadastro. Vamos continuar de onde você parou, sem precisar preencher tudo de novo.",
    });
  }

  if (claim.pendingCreation) {
    auditLog({ idempotencyKey, result: "pending_in_flight", docDigits: primaryDoc, identityHash: paths.identityHash });
    return sendJson(res, 202, {
      ok: true,
      pending: true,
      idempotencyKey: claim.idempotencyKey,
      message: "Estamos confirmando seu cadastro. Aguarde alguns segundos…",
    });
  }

  // 4. Monta payload e chama POST /connection
  const connectionData = {
    installationNumber,
    cpf: cpfDigits,
    name,
    birthDate,
    phone: phoneDigits,
    email,
    powerCompany,
    averageConsumption,
    energyBoxType,
    state,
    cep: cepDigits,
    address,
    number,
    neighborhood,
    city,
    idsolcontratovalidacao: idsol,
    sendcontract: false,
  };
  if (accountType === "PJ") {
    connectionData.cnpj = cnpjDigits;
    connectionData.companyName = companyName;
    if (companyFantasyName) connectionData.companyFantasyName = companyFantasyName.slice(0, 120);
  }
  if (d.complement) connectionData.complement = String(d.complement).trim().slice(0, 120);
  if (typeof d.discount === "number" && d.discount > 0) connectionData.discount = d.discount;
  if (d.energyBillPassword) connectionData.energyBillPassword = String(d.energyBillPassword).slice(0, 20);
  if (d.distributorLogin) connectionData.distributorLogin = String(d.distributorLogin).trim().slice(0, 120);
  if (d.distributorPassword) connectionData.distributorPassword = String(d.distributorPassword).slice(0, 120);

  const connRes = await igreenFetch("/connection", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: connectionData }),
    timeoutMs: 45000,
    retries: 0,
  });

  // 5. Timeout ou falha de comunicação (ou simulação em DEV): verificar GET /connection/check antes de liberar
  if (simulateTimeout || (!connRes.ok && (connRes.status >= 502 || connRes.status === 0))) {
    const recoveryCheck = await igreenFetch(
      `/connection/check?installationNumber=${encodeURIComponent(instClean)}&powerCompany=${encodeURIComponent(powerCompany)}&state=${encodeURIComponent(state)}`,
      { method: "GET", timeoutMs: 15000, retries: 1 }
    );
    if (recoveryCheck.ok && recoveryCheck.payload?.data?.exists && recoveryCheck.payload?.data?.customerId) {
      const recoveredId = recoveryCheck.payload.data.customerId;
      await finalizeIdentityClaim(paths, {
        customerId: recoveredId,
        accountType,
        status: recoveryCheck.payload.data.status || "CREATED",
        idempotencyKey,
        stage: "verify_code",
      });
      await igreenFetch(`/customers/${recoveredId}/terms-acceptance`, { method: "POST", timeoutMs: 15000, retries: 0 }).catch(() => {});
      const resume = await getResumeInfo(recoveredId);
      auditLog({
        idempotencyKey,
        result: "recovered_from_timeout",
        customerId: recoveredId,
        docDigits: primaryDoc,
        identityHash: paths.identityHash,
        attribution: body?.attribution,
      });
      return sendJson(res, 200, {
        ok: true,
        recovered: true,
        customerId: recoveredId,
        idempotencyKey,
        nextStep: resume.nextStep,
        signatureUrl: resume.signatureUrl,
        ...(resume.devCode ? { devCode: resume.devCode } : {}),
        message: "Você já começou seu cadastro. Vamos continuar de onde você parou, sem precisar preencher tudo de novo.",
      });
    }
    await releaseIdentityClaim(paths.identityPath);
    auditLog({ idempotencyKey, result: "timeout_uncreated", docDigits: primaryDoc, identityHash: paths.identityHash });
    return sendJson(res, 504, {
      ok: false,
      retryable: true,
      idempotencyKey,
      error: "Estamos confirmando seu cadastro. Clique em concluir novamente em alguns segundos.",
    });
  }

  // Erro definitivo de validação/regra (400/422): libera claim para o cliente corrigir e tentar de novo
  if (!connRes.ok || !connRes.payload?.data?.customerId) {
    await releaseIdentityClaim(paths.identityPath);
    auditLog({
      idempotencyKey,
      result: "error",
      docDigits: primaryDoc,
      identityHash: paths.identityHash,
      requestId: connRes.requestId,
    });
    return sendJson(res, connRes.status >= 500 ? 502 : connRes.status, {
      ok: false,
      error: connRes.userMessage || "Não foi possível concluir seu cadastro agora. Tente novamente.",
    });
  }

  const { customerId, status, verificationRequired } = connRes.payload.data;

  // 6. Finaliza claim como 'created' e grava índices
  await finalizeIdentityClaim(paths, {
    customerId,
    accountType,
    status: status || "CREATED",
    idempotencyKey,
    stage: verificationRequired === false ? "completed" : "verify_code",
  }).catch((err) => {
    console.warn("[registry] finalize error:", { customerId, msg: err?.message || "unknown" });
  });

  // 7. Registra aceite dos termos (sem repetir POST /connection se falhar)
  let termsAccepted = false;
  for (let i = 0; i < 2; i += 1) {
    const termsRes = await igreenFetch(`/customers/${customerId}/terms-acceptance`, {
      method: "POST",
      timeoutMs: 20000,
      retries: 0,
    });
    if (termsRes.ok) {
      termsAccepted = true;
      break;
    }
    if (i === 0) await new Promise((r) => setTimeout(r, 700));
  }

  auditLog({
    idempotencyKey,
    result: "created",
    customerId,
    docDigits: primaryDoc,
    identityHash: paths.identityHash,
    attribution: body?.attribution,
    requestId: connRes.requestId,
  });

  if (!termsAccepted) {
    return sendJson(res, 200, {
      ok: true,
      customerId,
      idempotencyKey,
      termsAccepted: false,
      nextStep: "finalizing",
      message: "Cadastro recebido! Estamos finalizando a confirmação dos seus termos.",
    });
  }

  let devCode = null;
  if (isDevEnv() && process.env.IGREEN_ENV !== "prod" && verificationRequired !== false) {
    const codeRes = await igreenFetch(`/connection/${customerId}/verification-code`, {
      method: "GET",
      timeoutMs: 12000,
      retries: 0,
    });
    if (codeRes.ok && codeRes.payload?.data?.code) devCode = String(codeRes.payload.data.code);
  }

  return sendJson(res, 200, {
    ok: true,
    customerId,
    idempotencyKey,
    termsAccepted: true,
    nextStep: verificationRequired === false ? "completed" : "verify_code",
    message:
      verificationRequired === false
        ? "Cadastro concluído com sucesso!"
        : "Cadastro criado! Digite o código de 6 dígitos enviado para o seu WhatsApp.",
    ...(devCode ? { devCode } : {}),
  });
};
