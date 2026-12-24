/**
 * Pix "copia e cola" (BR Code estático) para a chave Pix da loja, com o
 * valor do pedido já dentro. Padrão do Banco Central (Manual de Padrões
 * para Iniciação do Pix, EMV QRCPS): campos ID + tamanho + valor e CRC16
 * no fim. Não fala com banco nenhum; só monta o texto.
 *
 * A chave, o nome e a cidade vêm de variáveis de ambiente (PIX_CHAVE,
 * PIX_CHAVE_NOME, PIX_CHAVE_CIDADE), nunca do código nem do painel: quem
 * mexe no painel não consegue desviar o Pix para outra conta.
 */

export type PixKeyType = "cpf" | "cnpj" | "email" | "phone" | "evp";

export type PixStaticConfig = {
  key: string;
  keyType: PixKeyType;
  merchantName: string;
  merchantCity: string;
};

const EVP_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i;

/**
 * Normaliza a chave como o DICT espera: CPF/CNPJ só dígitos, e-mail em
 * minúsculas, celular "+55" + DDD + número, aleatória (EVP) em minúsculas.
 * Chave que não parece nenhum dos tipos: null (fica desligado).
 */
export function normalizePixKey(raw: string | null | undefined): { key: string; type: PixKeyType } | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (EVP_RE.test(value)) return { key: value.toLowerCase(), type: "evp" };
  if (value.includes("@")) return EMAIL_RE.test(value) && value.length <= 77 ? { key: value.toLowerCase(), type: "email" } : null;
  if (value.startsWith("+")) {
    const digits = value.replace(/\D/g, "");
    return /^55\d{10,11}$/.test(digits) ? { key: `+${digits}`, type: "phone" } : null;
  }
  const digits = value.replace(/\D/g, "");
  if (digits.length === 11 && /^[\d.\-\s]+$/.test(value)) return { key: digits, type: "cpf" };
  if (digits.length === 14 && /^[\d.\-/\s]+$/.test(value)) return { key: digits, type: "cnpj" };
  return null;
}

/** Texto do BR Code: sem acento, só letras/números/espaço, maiúsculas, cortado. */
export function brCodeText(raw: string | null | undefined, maxLen: number): string {
  return String(raw ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .slice(0, maxLen)
    .trim();
}

/** Liga o Pix pela chave só com chave, nome e cidade válidos no ambiente. */
export function pixStaticConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PixStaticConfig | null {
  const key = normalizePixKey(env.PIX_CHAVE);
  const merchantName = brCodeText(env.PIX_CHAVE_NOME, 25);
  const merchantCity = brCodeText(env.PIX_CHAVE_CIDADE, 15);
  if (!key || !merchantName || !merchantCity) return null;
  return { key: key.key, keyType: key.type, merchantName, merchantCity };
}

function emv(id: string, value: string): string {
  const len = Buffer.byteLength(value, "utf8");
  if (len > 99) throw new Error(`Campo ${id} do Pix grande demais.`);
  return `${id}${String(len).padStart(2, "0")}${value}`;
}

/** CRC16-CCITT (polinômio 0x1021, início 0xFFFF), em 4 dígitos hex maiúsculos. */
export function crc16Ccitt(text: string): string {
  let crc = 0xffff;
  for (const byte of Buffer.from(text, "utf8")) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

/** Identificador do Pix (campo 62-05): só letras e números, até 25. */
export function pixTxid(raw: string | null | undefined): string {
  const clean = String(raw ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, 25);
  return clean || "***";
}

/**
 * Monta o "copia e cola". amountCents > 0 vai no campo 54 com ponto e 2
 * casas (ex.: 220.37). txid identifica o pedido quando o banco repassa.
 */
export function buildStaticPixBrCode(params: {
  config: PixStaticConfig;
  amountCents: number;
  txid?: string | null;
}): string {
  const cents = Math.round(Number(params.amountCents));
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new Error("Valor do Pix inválido.");
  if (cents > 99_999_999_99) throw new Error("Valor do Pix grande demais.");
  const amount = `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

  const merchantAccount = emv("00", "br.gov.bcb.pix") + emv("01", params.config.key);
  const payload = emv("00", "01")
    + emv("26", merchantAccount)
    + emv("52", "0000")
    + emv("53", "986")
    + emv("54", amount)
    + emv("58", "BR")
    + emv("59", params.config.merchantName)
    + emv("60", params.config.merchantCity)
    + emv("62", emv("05", pixTxid(params.txid)))
    + "6304";
  return payload + crc16Ccitt(payload);
}

export type ParsedBrCodeField = { id: string; value: string };

/** Lê o BR Code de volta (campos de primeiro nível). Só pra conferência/testes. */
export function parseBrCode(code: string): ParsedBrCodeField[] {
  const fields: ParsedBrCodeField[] = [];
  let i = 0;
  while (i + 4 <= code.length) {
    const id = code.slice(i, i + 2);
    const len = Number(code.slice(i + 2, i + 4));
    if (!Number.isInteger(len)) break;
    fields.push({ id, value: code.slice(i + 4, i + 4 + len) });
    i += 4 + len;
  }
  return fields;
}

/** CRC do código bate (o banco recusa o código se não bater). */
export function brCodeCrcOk(code: string): boolean {
  if (code.length < 8 || code.slice(-8, -4) !== "6304") return false;
  return crc16Ccitt(code.slice(0, -4)) === code.slice(-4).toUpperCase();
}
