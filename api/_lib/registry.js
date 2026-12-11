const crypto = require("crypto");
const { head, put, BlobNotFoundError, BlobPreconditionFailedError } = require("@vercel/blob");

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

async function existsInBlob(pathname) {
  try {
    await head(pathname);
    return true;
  } catch (err) {
    if (err instanceof BlobNotFoundError || err?.name === "BlobNotFoundError" || err?.status === 404) {
      return false;
    }
    throw err;
  }
}

async function checkRegistryKeys({ documentDigits, email, installationNumber, powerCompany, state }) {
  if (!process.env.BLOB_READ_WRITE_TOKEN || !getSalt()) {
    console.warn("[registry] Storage or salt not configured; skipping local registry check");
    return { exists: false, matched: null };
  }

  const checks = [];
  if (documentDigits) {
    const docPath = `registry/doc/${hashValue("doc", documentDigits)}.json`;
    checks.push(existsInBlob(docPath).then((hit) => (hit ? "doc" : null)));
  }
  if (email) {
    const emailPath = `registry/email/${hashValue("email", email)}.json`;
    checks.push(existsInBlob(emailPath).then((hit) => (hit ? "email" : null)));
  }
  const instKey = buildInstallationKey(installationNumber, powerCompany, state);
  if (instKey) {
    const instPath = `registry/installation/${hashValue("inst", instKey)}.json`;
    checks.push(existsInBlob(instPath).then((hit) => (hit ? "installation" : null)));
  }

  if (!checks.length) return { exists: false, matched: null };

  const results = await Promise.all(checks);
  const matched = results.find(Boolean) || null;
  return { exists: Boolean(matched), matched };
}

async function putRegistryRecord(pathname, payload) {
  try {
    await put(pathname, JSON.stringify(payload), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: "application/json",
    });
    return { written: true, conflict: false };
  } catch (err) {
    if (
      err instanceof BlobPreconditionFailedError ||
      err?.name === "BlobPreconditionFailedError" ||
      err?.status === 412 ||
      String(err?.message || "").toLowerCase().includes("already exists")
    ) {
      return { written: false, conflict: true };
    }
    throw err;
  }
}

async function writeRegistryKeys({
  documentDigits,
  email,
  installationNumber,
  powerCompany,
  state,
  customerId,
  accountType,
  status,
}) {
  if (!process.env.BLOB_READ_WRITE_TOKEN || !getSalt()) {
    console.warn("[registry] Storage or salt not configured; skipping write");
    return { ok: false, skipped: true };
  }

  const record = {
    customerId,
    accountType,
    status: status || "CREATED",
    createdAt: new Date().toISOString(),
  };

  const writes = [];
  if (documentDigits) {
    writes.push(putRegistryRecord(`registry/doc/${hashValue("doc", documentDigits)}.json`, record));
  }
  if (email) {
    writes.push(putRegistryRecord(`registry/email/${hashValue("email", email)}.json`, record));
  }
  const instKey = buildInstallationKey(installationNumber, powerCompany, state);
  if (instKey) {
    writes.push(putRegistryRecord(`registry/installation/${hashValue("inst", instKey)}.json`, record));
  }

  const results = await Promise.all(writes);
  return {
    ok: true,
    conflicts: results.filter((r) => r.conflict).length,
  };
}

module.exports = {
  checkRegistryKeys,
  writeRegistryKeys,
};
