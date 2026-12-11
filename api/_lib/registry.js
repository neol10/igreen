const crypto = require("crypto");
const { head, get, put, del, BlobNotFoundError, BlobPreconditionFailedError } = require("@vercel/blob");

function getSalt() {
  return process.env.REGISTRY_SALT || "";
}

function hashValue(namespace, rawValue) {
  const salt = getSalt();
  if (!salt) {
    throw new Error("REGISTRY_SALT_MISSING");
  }
  const normalized = String(rawValue || "").trim().toLowerCase();
  return crypto
    .createHash("sha256")
    .update(`${salt}:${namespace}:${normalized}`)
    .digest("hex");
}

function buildInstallationKey(installationNumber, powerCompany, state) {
  const inst = String(installationNumber || "").replace(/\D/g, "");
  const comp = String(powerCompany || "").trim().toUpperCase();
  const uf = String(state || "").trim().toUpperCase();
  if (!inst || !comp || !uf) return "";
  return `${inst}|${comp}|${uf}`;
}

function buildIdentityKey({ documentDigits, installationNumber, powerCompany, state }) {
  const doc = String(documentDigits || "").replace(/\D/g, "");
  const instKey = buildInstallationKey(installationNumber, powerCompany, state);
  if (!doc || !instKey) return "";
  return `${doc}|${instKey}`;
}

function getPaths({ documentDigits, email, installationNumber, powerCompany, state }) {
  const idKey = buildIdentityKey({ documentDigits, installationNumber, powerCompany, state });
  const instKey = buildInstallationKey(installationNumber, powerCompany, state);
  return {
    identityHash: idKey ? hashValue("id", idKey) : null,
    identityPath: idKey ? `registry/identity/${hashValue("id", idKey)}.json` : null,
    docHash: documentDigits ? hashValue("doc", documentDigits) : null,
    docPath: documentDigits ? `registry/doc/${hashValue("doc", documentDigits)}.json` : null,
    emailPath: email ? `registry/email/${hashValue("email", email)}.json` : null,
    instPath: instKey ? `registry/installation/${hashValue("inst", instKey)}.json` : null,
  };
}

async function readBlobJson(pathname) {
  if (!pathname || !process.env.BLOB_READ_WRITE_TOKEN || !getSalt()) return null;
  try {
    const res = await get(pathname, { access: "private", useCache: false });
    if (!res || !res.stream) return null;
    const reader = res.stream.getReader();
    const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (err) {
    if (err instanceof BlobNotFoundError || err?.name === "BlobNotFoundError" || err?.status === 404) {
      return null;
    }
    throw err;
  }
}

async function putBlobJson(pathname, payload, allowOverwrite = false) {
  try {
    await put(pathname, JSON.stringify(payload), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite,
      contentType: "application/json",
    });
    return { written: true, conflict: false };
  } catch (err) {
    if (
      !allowOverwrite &&
      (err instanceof BlobPreconditionFailedError ||
        err?.name === "BlobPreconditionFailedError" ||
        err?.status === 412 ||
        String(err?.message || "").toLowerCase().includes("already exists"))
    ) {
      return { written: false, conflict: true };
    }
    throw err;
  }
}

async function acquireIdentityClaim(identityPath, idempotencyKey) {
  if (!identityPath || !process.env.BLOB_READ_WRITE_TOKEN || !getSalt()) {
    return { acquired: true, skipped: true };
  }

  const claimPayload = {
    state: "creating",
    idempotencyKey,
    createdAt: new Date().toISOString(),
  };

  const firstTry = await putBlobJson(identityPath, claimPayload, false);
  if (firstTry.written) {
    return { acquired: true, skipped: false };
  }

  // Claim já existe! Faz poll até virar 'created' ou expirar
  for (let i = 0; i < 8; i += 1) {
    const existing = await readBlobJson(identityPath);
    if (!existing) {
      // Foi liberado (ex: erro de validação na outra requisição) -> tenta adquirir novamente
      const retry = await putBlobJson(identityPath, claimPayload, false);
      if (retry.written) return { acquired: true, skipped: false };
    } else if (existing.state === "created" && existing.customerId) {
      return { acquired: false, existing };
    } else if (existing.state === "creating") {
      const ageMs = Date.now() - new Date(existing.createdAt || 0).getTime();
      if (ageMs > 120000) {
        // Claim órfão (> 2 min) -> sobrescreve com novo claim
        await putBlobJson(identityPath, claimPayload, true);
        return { acquired: true, skipped: false };
      }
    }
    await new Promise((r) => setTimeout(r, 850));
  }

  const finalCheck = await readBlobJson(identityPath);
  if (finalCheck && finalCheck.state === "created" && finalCheck.customerId) {
    return { acquired: false, existing: finalCheck };
  }
  return {
    acquired: false,
    pendingCreation: true,
    idempotencyKey: finalCheck?.idempotencyKey || idempotencyKey,
  };
}

async function finalizeIdentityClaim(paths, { customerId, accountType, status, idempotencyKey, stage }) {
  if (!paths.identityPath || !process.env.BLOB_READ_WRITE_TOKEN || !getSalt()) return;
  const now = new Date().toISOString();
  const identityRecord = {
    state: "created",
    customerId,
    accountType,
    status: status || "CREATED",
    stage: stage || "verify_code",
    idempotencyKey: idempotencyKey || null,
    createdAt: now,
    updatedAt: now,
  };
  await putBlobJson(paths.identityPath, identityRecord, true);

  const indexRecord = {
    identityHash: paths.identityHash,
    docHash: paths.docHash,
    customerId,
    accountType,
    status: status || "CREATED",
    createdAt: now,
  };
  const writes = [];
  if (paths.docPath) writes.push(putBlobJson(paths.docPath, indexRecord, false));
  if (paths.emailPath) writes.push(putBlobJson(paths.emailPath, indexRecord, false));
  if (paths.instPath) writes.push(putBlobJson(paths.instPath, indexRecord, false));
  await Promise.all(writes);
}

async function releaseIdentityClaim(identityPath) {
  if (!identityPath || !process.env.BLOB_READ_WRITE_TOKEN || !getSalt()) return;
  try {
    await del(identityPath);
  } catch (err) {
    console.warn("[registry] release claim failed:", err?.message || "unknown");
  }
}

module.exports = {
  getPaths,
  readBlobJson,
  acquireIdentityClaim,
  finalizeIdentityClaim,
  releaseIdentityClaim,
};
