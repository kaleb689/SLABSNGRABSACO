import { Resolver } from "node:dns/promises";
import { dkimVerify } from "mailauth";

const retailerDomains = new Map([
  ["Target", "target.com"], ["Walmart", "walmart.com"], ["Pokémon Center", "pokemoncenter.com"],
  ["Costco", "costco.com"], ["Sam’s Club", "samsclub.com"]
]);
const bindingHeaders = ["from", "to", "subject", "message-id", "date"];
const matchesDomain = (domain, root) => domain === root || domain.endsWith("." + root);
const dns = new Resolver({ timeout: 2500, tries: 1 });

export async function authenticateRaffleWin(source, { retailer, sender, recipientEmail, messageId, subject, parsed, receivedAt }, resolveTxt = name => dns.resolveTxt(name)) {
  const root = retailerDomains.get(retailer);
  const signedDate = parsed.date?.getTime();
  if (!Number.isFinite(signedDate) || signedDate > receivedAt + 300000 || receivedAt - signedDate > 36 * 3600000) return false;
  if (!root || !sender || !recipientEmail || !messageId || parsed.messageId !== messageId || parsed.subject !== subject ||
      parsed.from?.value?.length !== 1 || parsed.to?.value?.length !== 1 ||
      parsed.from.value[0].address?.toLowerCase() !== sender.toLowerCase() ||
      parsed.to.value[0].address?.toLowerCase() !== recipientEmail ||
      !matchesDomain(sender.toLowerCase().split("@").at(-1), root)) return false;
  const headers = source.toString("latin1").split(/\r?\n\r?\n/, 1)[0];
  const needed = bindingHeaders.concat(["content-type", "content-transfer-encoding", "mime-version"]
    .filter(name => new RegExp("^" + name + ":", "im").test(headers)));
  for (const name of needed) {
    if ((headers.match(new RegExp("^" + name + ":", "gim")) || []).length !== 1) return false;
  }
  try {
    const { results } = await dkimVerify(source, {
      rejectRsaSha1: true,
      resolver: async (name, type) => {
        if (String(type).toUpperCase() === "TXT" && matchesDomain(name.toLowerCase(), root)) return resolveTxt(name);
        throw Object.assign(new Error("Unrecognized signature domain"), { code: "ENODATA" });
      }
    });
    return results.some(result => {
      const signed = String(result.signingHeaders?.keys || "").toLowerCase().split(/:\s*/);
      return result.status?.result === "pass" && result.signatureTimeValid !== false && !result.canonBodyLengthLimited &&
        matchesDomain(String(result.signingDomain).toLowerCase(), root) && needed.every(header => signed.includes(header));
    });
  } catch {
    return false;
  }
}
