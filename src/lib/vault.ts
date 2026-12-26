/**
 * Encrypted export/import ("vault") for the user's medication data.
 *
 * Everything happens on-device with Web Crypto: PBKDF2-SHA-256 derives an AES-GCM key from a
 * passphrase; the (optionally gzip-compressed) JSON is encrypted with a random IV, and the file
 * header is bound to the ciphertext as AES-GCM additional data so any header tampering is detected.
 * No data, passphrase, or key ever leaves the device, and nothing here is logged.
 */
import type { ZxcvbnResult } from '@zxcvbn-ts/core';
import type { AppData } from '../../shared/types';
import { VaultError, validateAppData } from './mergeData';
export { VaultError, mergeAppData, validateAppData, validateDoseLog, validateMedication, type VaultErrorCode } from './mergeData';

export interface VaultFile {
  format: 'medtracker-vault';
  version: 1;
  createdAt: string;
  compressed: boolean;
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string };
  cipher: { name: 'AES-GCM'; iv: string };
  ciphertext: string;
}

export const MIN_PASSPHRASE_LENGTH = 10;
/** Anything shorter is never rated strong, whatever it's made of. */
export const MIN_STRONG_LENGTH = 12;

const KDF_ITERATIONS = 600_000;
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 5_000_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Upper bound on decompressed plaintext, to defeat decompression bombs. */
const MAX_PLAINTEXT_BYTES = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------------------------

type Bytes = Uint8Array<ArrayBuffer>;

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function fromBase64(b64: string, what: string): Bytes {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new VaultError('invalid-file', `The backup file is damaged (${what} is malformed).`);
  }
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randomBytes(n: number): Bytes {
  const out = new Uint8Array(new ArrayBuffer(n));
  globalThis.crypto.getRandomValues(out);
  return out;
}

function utf8(s: string): Bytes {
  const enc = new TextEncoder().encode(s);
  const out = new Uint8Array(new ArrayBuffer(enc.length));
  out.set(enc);
  return out;
}

async function streamThrough(
  input: Bytes,
  transform: CompressionStream | DecompressionStream,
  maxBytes: number,
): Promise<Bytes> {
  const writer = transform.writable.getWriter();
  // Don't await write/close before reading: backpressure would deadlock on large inputs.
  const writing = writer.write(input).then(() => writer.close());
  const reader = transform.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel();
        throw new VaultError('invalid-data', 'The backup is too large to import.');
      }
      chunks.push(value);
    }
    await writing;
  } catch (e) {
    writing.catch(() => undefined);
    if (e instanceof VaultError) throw e;
    throw new VaultError('invalid-data', 'The backup contents could not be decompressed.');
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Crypto
// ---------------------------------------------------------------------------------------------

function normalizePassphrase(passphrase: string): string {
  return passphrase.normalize('NFKC');
}

async function deriveKey(passphrase: string, salt: Bytes, iterations: number): Promise<CryptoKey> {
  const subtle = globalThis.crypto.subtle;
  const material = await subtle.importKey('raw', utf8(normalizePassphrase(passphrase)), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Canonical header bytes (fixed key order) bound to the ciphertext as AES-GCM additional data. */
function headerAad(h: Omit<VaultFile, 'ciphertext'>): Bytes {
  return utf8(
    JSON.stringify({
      format: h.format,
      version: h.version,
      createdAt: h.createdAt,
      compressed: h.compressed,
      kdf: { name: h.kdf.name, hash: h.kdf.hash, iterations: h.kdf.iterations, salt: h.kdf.salt },
      cipher: { name: h.cipher.name, iv: h.cipher.iv },
    }),
  );
}

export async function encryptVault(data: AppData, passphrase: string): Promise<VaultFile> {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new VaultError('invalid-data', `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
  // Validate before encrypting so anything that can be exported can also be imported.
  const clean = validateAppData(JSON.parse(JSON.stringify(data)));
  const subtle = globalThis.crypto.subtle;
  let plaintext = utf8(JSON.stringify(clean));
  let compressed = false;
  if (typeof CompressionStream !== 'undefined') {
    plaintext = await streamThrough(plaintext, new CompressionStream('gzip'), MAX_PLAINTEXT_BYTES);
    compressed = true;
  }
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const header: Omit<VaultFile, 'ciphertext'> = {
    format: 'medtracker-vault',
    version: 1,
    createdAt: new Date().toISOString(),
    compressed,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KDF_ITERATIONS, salt: toBase64(salt) },
    cipher: { name: 'AES-GCM', iv: toBase64(iv) },
  };
  const key = await deriveKey(passphrase, salt, KDF_ITERATIONS);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: headerAad(header) }, key, plaintext);
  return { ...header, ciphertext: toBase64(new Uint8Array(ct)) };
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** Validates the envelope only (not the decrypted data). */
function parseVaultFile(file: unknown): VaultFile {
  if (!isRecord(file) || file.format !== 'medtracker-vault') {
    throw new VaultError('invalid-file');
  }
  if (typeof file.version !== 'number') throw new VaultError('invalid-file');
  if (file.version !== 1) throw new VaultError('unsupported-version');
  const { createdAt, compressed, kdf, cipher, ciphertext } = file;
  if (typeof createdAt !== 'string' || createdAt.length > 64) throw new VaultError('invalid-file');
  if (typeof compressed !== 'boolean') throw new VaultError('invalid-file');
  if (!isRecord(kdf) || kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256') throw new VaultError('invalid-file');
  if (
    typeof kdf.iterations !== 'number' ||
    !Number.isInteger(kdf.iterations) ||
    kdf.iterations < MIN_ITERATIONS ||
    kdf.iterations > MAX_ITERATIONS
  ) {
    throw new VaultError('invalid-file', 'The backup file uses unsupported encryption settings.');
  }
  if (typeof kdf.salt !== 'string' || kdf.salt.length > 256) throw new VaultError('invalid-file');
  if (!isRecord(cipher) || cipher.name !== 'AES-GCM' || typeof cipher.iv !== 'string' || cipher.iv.length > 64) {
    throw new VaultError('invalid-file');
  }
  if (typeof ciphertext !== 'string' || ciphertext.length < 24 || ciphertext.length > MAX_FILE_BYTES * 2) {
    throw new VaultError('invalid-file');
  }
  return {
    format: 'medtracker-vault',
    version: 1,
    createdAt,
    compressed,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: kdf.iterations, salt: kdf.salt },
    cipher: { name: 'AES-GCM', iv: cipher.iv },
    ciphertext,
  };
}

export async function decryptVault(file: unknown, passphrase: string): Promise<AppData> {
  const vault = parseVaultFile(file);
  const salt = fromBase64(vault.kdf.salt, 'salt');
  const iv = fromBase64(vault.cipher.iv, 'IV');
  if (salt.length < 8 || salt.length > 64 || iv.length !== IV_BYTES) {
    throw new VaultError('invalid-file', 'The backup file is damaged (bad salt or IV).');
  }
  const ct = fromBase64(vault.ciphertext, 'ciphertext');

  const key = await deriveKey(passphrase, salt, vault.kdf.iterations);
  let plain: Bytes;
  try {
    const buf = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: headerAad(vault) },
      key,
      ct,
    );
    plain = new Uint8Array(buf);
  } catch {
    throw new VaultError('wrong-passphrase');
  }
  if (vault.compressed) {
    if (typeof DecompressionStream === 'undefined') {
      throw new VaultError('invalid-data', 'This browser cannot open compressed backups.');
    }
    plain = await streamThrough(plain, new DecompressionStream('gzip'), MAX_PLAINTEXT_BYTES);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    throw new VaultError('invalid-data', 'The backup contents are not valid JSON.');
  }
  return validateAppData(parsed);
}

// Validation and mergeAppData live in ./mergeData so startup paths don't pull in vault crypto and the word list.

// ---------------------------------------------------------------------------------------------
// File I/O
// ---------------------------------------------------------------------------------------------

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function downloadFile(content: string, filename: string, type = 'application/octet-stream'): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function downloadVault(file: VaultFile): void {
  const now = new Date();
  const name = `dosely-backup-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.medvault`;
  downloadFile(JSON.stringify(file), name);
}

export async function readVaultFile(file: File): Promise<unknown> {
  if (file.size > MAX_FILE_BYTES) {
    throw new VaultError('invalid-file', 'That file is too large to be a backup (limit 20 MB).');
  }
  let text: string;
  try {
    text = await file.text();
  } catch {
    throw new VaultError('invalid-file', 'The file could not be read.');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new VaultError('invalid-file');
  }
}

// ---------------------------------------------------------------------------------------------
// Passphrases
// ---------------------------------------------------------------------------------------------

/** Uniform random integer in [0, n) using rejection sampling (no modulo bias). */
function randomInt(n: number): number {
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  const buf = new Uint32Array(1);
  for (;;) {
    globalThis.crypto.getRandomValues(buf);
    if (buf[0]! < limit) return buf[0]! % n;
  }
}

const MIN_GENERATED_WORDS = 6;
const MIN_DISTINCT_GENERATED_WORDS = 4;

export function generatePassphrase(words: 4 | 6 = 6): string {
  for (;;) {
    const out: string[] = [];
    for (let i = 0; i < words; i++) out.push(WORDS[randomInt(WORDS.length)]!);
    // Words are drawn with replacement; a draw that's mostly repeats (about one in a million at six
    // words) is drawn again, so the result is always one the strength check recognises as its own.
    if (new Set(out).size >= MIN_DISTINCT_GENERATED_WORDS) return out.join('-');
  }
}

// ---------------------------------------------------------------------------------------------
// Passphrase strength
// ---------------------------------------------------------------------------------------------
//
// zxcvbn (zxcvbn-ts, with its common and English dictionaries) does the rating, loaded on demand: it
// and its dictionaries are about 1 MB, so they're a chunk of their own that's fetched the first
// time a passphrase is being chosen. A passphrase is never rated, and so never accepted, before
// that has loaded: `loadStrengthChecker()` rejects when it can't (offline), and callers treat that
// as "can't check", never as "fine".

export type StrengthLevel = 'easy' | 'almost' | 'strong';

export interface PassphraseStrength {
  /** zxcvbn's scale: 0 to 3 are at most 10^3, 10^6, 10^8 and 10^10 guesses, 4 is more. */
  score: 0 | 1 | 2 | 3 | 4;
  /** What the user is told. Only 'strong' is accepted for a new passphrase. */
  level: StrengthLevel;
}

/**
 * Someone with a copy of the encrypted data can guess as fast as their hardware allows. At 600,000
 * PBKDF2 rounds one fast graphics card tries about 18,000 a second, so scores 1, 2 and 3 last up to
 * about a minute, 1.5 hours and 6 days. Hence only the top score counts as strong.
 */
const strengthOf = (score: PassphraseStrength['score']): PassphraseStrength => ({
  score,
  level: score === 4 ? 'strong' : score === 3 ? 'almost' : 'easy',
});

/** Only this much of a passphrase is rated (zxcvbn's cost grows with length). */
const MAX_RATED_LENGTH = 128;

type StrengthChecker = (passphrase: string) => PassphraseStrength;
let strengthChecker: StrengthChecker | null = null;
let strengthLoading: Promise<StrengthChecker> | null = null;

/** Loads the strength checker. Resolves at once when it already has; a failure can be retried. */
export function loadStrengthChecker(): Promise<void> {
  if (strengthChecker) return Promise.resolve();
  strengthLoading ??= import('./strengthEngine').then(
    ({ createZxcvbn }) => (strengthChecker = createStrengthChecker(createZxcvbn())),
    (e: unknown) => {
      strengthLoading = null; // so the next call tries again
      throw e;
    },
  );
  return strengthLoading.then(() => undefined);
}

export function isStrengthCheckerLoaded(): boolean {
  return strengthChecker !== null;
}

/** The rating once the checker has loaded, `null` before: callers must not accept on `null`. */
export function rateLoadedPassphrase(passphrase: string): PassphraseStrength | null {
  return strengthChecker ? strengthChecker(passphrase) : null;
}

/** Rates a passphrase, loading the checker first. Rejects when it can't be loaded. */
export async function estimatePassphraseStrength(passphrase: string): Promise<PassphraseStrength> {
  await loadStrengthChecker();
  return strengthChecker!(passphrase);
}

type Zxcvbn = (password: string) => ZxcvbnResult;

/** Separators people put between the words of a passphrase. */
export const TOKEN_SEPARATORS = /[\s\-_.,:;/|\\\u2010-\u2015\u00b7]+/u;
const PATTERN_TYPES = new Set(['sequence', 'spatial', 'repeat']);
const LEET: Record<string, string> = { '@': 'a', '4': 'a', '8': 'b', '3': 'e', '1': 'i', '0': 'o', $: 's', '5': 's', '7': 't' };

/** What a token says once decoration is stripped: "Dog2" and "d0g1" both say "dog". */
function tokenStem(token: string): string {
  const lower = token.toLowerCase();
  const bare = lower.replace(/\d+$/, '') || lower;
  return bare.replace(/[@$0-9]/g, (c) => LEET[c] ?? c);
}

/** Is the whole of `text` explained by one repeat, run or keyboard walk? */
function isPatternOnly(zx: Zxcvbn, text: string): boolean {
  if (text.length < 3) return false;
  const seq = zx(text).sequence;
  return seq.length === 1 && PATTERN_TYPES.has(seq[0]!.pattern) && seq[0]!.token.length === text.length;
}

/**
 * The generator's own output (`generatePassphrase`, 6 words by default): only lowercase words of
 * the app's list joined by "-", six or more, at least 4 different. Drawn from a list of about
 * 1,000, so a shared beginning ("sun-sunny"), a chance repeat or alphabetical order is possible
 * and says nothing about it. This one narrow shape is exempt from the structure checks below (it
 * still gets zxcvbn's own score).
 */
function isGeneratedShape(passphrase: string, tokens: string[]): boolean {
  return (
    tokens.length >= MIN_GENERATED_WORDS &&
    /^[a-z]+(-[a-z]+)+$/.test(passphrase) &&
    tokens.every((t) => WORD_SET.has(t)) &&
    new Set(tokens).size >= MIN_DISTINCT_GENERATED_WORDS
  );
}

/**
 * zxcvbn's score, hardened against structure it doesn't see. Left alone it gives the top score to
 * things like "dog1 dog2 dog3 dog4", "apple:banana:cherry:grape" or "a1b2c3d4e5f6g7h8": it takes
 * each piece as a fresh pick, and charges any unknown 10-character string like a strong secret.
 * Each rule below can only lower the score.
 */
function createStrengthChecker(zx: Zxcvbn): StrengthChecker {
  return (input) => {
    const p = input.slice(0, MAX_RATED_LENGTH);
    if (!p) return strengthOf(0);
    const tokens = p.split(TOKEN_SEPARATORS).filter(Boolean);
    const raw = zx(p);
    let score: number = raw.score;
    if (!isGeneratedShape(p, tokens)) {
      // 1. A token counts once, whatever its case, leetspeak, trailing counter or ending: "the-the-the",
      //    "dog1 dog2 dog3", "p4ssw0rd pa55word", "apple apples applesauce" are each one pick.
      if (tokens.length > 1) {
        const stems = [...new Set(tokens.map(tokenStem))].sort((a, b) => a.length - b.length);
        const kept: string[] = [];
        for (const s of stems) if (!kept.some((k) => k.length >= 4 && s.startsWith(k))) kept.push(s);
        if (kept.length < tokens.length) score = Math.min(score, zx(kept.join(' ')).score);
      }
      // 2. Words in alphabetical order (either way) are a list, not four independent picks.
      if (tokens.length >= 4) {
        const t = tokens.map((x) => x.toLowerCase());
        const up = t.every((x, i) => i === 0 || t[i - 1]! <= x);
        const down = t.every((x, i) => i === 0 || t[i - 1]! >= x);
        if (up || down) score = Math.min(score, 1);
      }
      // 3. Mostly keyboard walks / runs / repeats ("qwe asd zxc rty").
      if (tokens.length >= 3) {
        const patterned = tokens.slice(0, 16).filter((t) => isPatternOnly(zx, t)).length;
        if (patterned * 2 >= Math.min(tokens.length, 16)) score = Math.min(score, 1);
      }
      // 4. Two interleaved runs ("a1b2c3d4", "aAbBcCdD", "1q2w3e4r").
      if (p.length >= 8) {
        const streams = [[], []] as string[][];
        [...p].forEach((ch, i) => streams[i % 2]!.push(ch));
        if (streams.some((s) => s.length >= 4 && isPatternOnly(zx, s.join('')))) score = Math.min(score, 1);
      }
      // 5. Mostly a word in leetspeak ("P@ssw0rd", "Th1sIsMyP4ssw0rd"): the first thing guessed.
      const leet = raw.sequence.reduce((n, m) => n + ('l33t' in m && m.l33t ? m.token.length : 0), 0);
      if (leet * 2 >= p.length) score = Math.min(score, 2);
      // 6. zxcvbn charges any run of characters it can't explain 10^length whatever it is, so every
      //    10-character string looks strong ("Tr0ub4dor&3"). Short ones can't be better than 2.
      if (p.length < MIN_STRONG_LENGTH) score = Math.min(score, 2);
    }
    return strengthOf(Math.max(0, Math.min(4, score)) as PassphraseStrength['score']);
  };
}

// prettier-ignore
const WORDS: readonly string[] = `
able acid acorn actor adapt adult agent agree ahead aim alarm album alert alive allow alone alpha
amber ample angel anger angle ankle apple april apron arena argue arise armor army arrow ash aside
asset atlas attic audio aunt autumn avoid awake award aware axis baby back bacon badge bagel baker
ball bamboo band bank barn basic basil basin batch beach bean bear beat beauty bed bee beef bell
belt bench berry bike bill bird black blade blank blast bleak blend bless blink bliss block bloom
blue board boat bold bone bonus book boot boss bottle bowl box brain brake brave bread brick bride
brief bright bring broad brook broom brown brush bubble bucket build bulb bunch burn burst bus bush
butter button buy cabin cable cactus cake calm camel camp canal candle candy canoe canvas canyon
cap cape card cargo carpet carrot cart case cash castle cat catch cave cedar ceiling cell cellar
chain chair chalk champ change chart chase cheap check cheek cheese cherry chess chest chick chief
child chill chime chip choir chord circle city civil claim clam clap class clay clean clear clerk
click cliff climb clip clock close cloth cloud clover clown club clue coach coal coast coat cobra
cocoa code coffee coin cold collar color comb comet comic cook cool copper coral cord corn cost
cotton couch cough count court cover cow crab craft crane crash crate crayon cream creek crew crib
crisp crop cross crowd crown crumb crush crystal cube cup curl curve cycle daily daisy dance dare
dark dash date dawn day deal dear deck deep deer delta denim dense desk detail dial diary dice diet
dig dime dinner dirt dish ditch dive dizzy dock doctor dog doll dome donut door dose dot dove down
dozen draft dragon draw dream dress drift drill drink drive drop drum dry duck dune dusk dust duty
dwarf eagle early earth ease east easy echo edge egg eight elbow elder elf elm email ember empty
end enemy energy engine enjoy enter envoy equal error essay even event ever exact exam extra eye
fable face fact fade fair fairy faith fall false fame fan farm fast fat fault feast fed feel fence
fern ferry fever few field fig fight file fill film final find fine finger fire firm first fish
fist five fix flag flame flash flat flavor fleet flint float flock flood floor flour flow flower
fluid flute fly foam fog foil fold folk food foot force forest fork form fort forty fossil four fox
frame free fresh friend frog front frost fruit fudge fuel full fun funny fur future gadget gain
game garden garlic gas gate gear gem ghost giant gift ginger giraffe girl give glad glass glide
globe glove glow glue goal goat gold golf good goose grace grade grain grand grape grass gravel
gray great green greet grid grill grin grip groom group grove grow guard guess guest guide guitar
gum gym habit hair half hall hammer hand happy harbor hard harp hat hawk hay hazel head heal heap
heart heat heavy hedge heel helm help hen herb hero hill hint hip hive hobby hockey hold hole holy
home honey hood hook hope horn horse hose hotel hour house human humble hunt hurry hut ice icon
idea igloo image inch index ink inn insect iron island ivory ivy jacket jade jam jar jazz jelly jet
jewel job join joke jolly joy judge juice jump jungle junior just kayak keen keep kettle key kick
kid kind king kiss kit kite kitten kiwi knee knife knit knob knock knot know label lace ladder lady
lake lamb lamp land lane lap large laser last late laugh lava lawn layer lazy leaf lean leap learn
leash leave left leg lemon lend lens leopard lesson letter level lever lid life lift light lily
limb lime line link lion lip list live lizard load loaf lobby local lock lodge log lone long look
loop lost loud love low luck lunch lung magic maid mail main major maker mall mango maple marble
march mark market mask mast match math maze meadow meal meat medal melon melt memo mend menu mercy
mesh metal meter mice middle mild mile milk mill mind mine mint minus mirror mist mitt mix model
moist mole mom money monk month moon moose moral moss moth motor mount mouse mouth move movie mud
mug mule music nail name nap navy neat neck needle nerve nest net never new news next nice night
nine noble nod noise noon north nose note novel nurse nut oak oar oasis oat ocean offer office
often oil old olive omen once onion open opera orange orbit order organ otter ounce outer oval oven
owl own ox oxygen oyster pace pack paddle page pail paint pair palace palm pan panda panel pants
paper parade park parrot party pasta paste patch path pause paw pea peace peach peak pear pearl
pedal peel pen pencil penny pepper perch pet phone photo piano pick picnic pie piece pig pilot pine
pink pipe pitch pizza place plain plan plane plant plate play plaza plot plug plum plus pocket poem
point polar pole pond pony pool poppy porch port post pot pouch powder power prefer press price
pride print prize pull pulse pump punch pupil puppy pure purple purse puzzle quack quail quake
queen quest quick quiet quilt quiz rabbit race radio raft rail rain raise ranch range rapid rare
raven razor reach read ready real reef relax relay rent rest rib rice rich ride ridge right ring
rinse ripe rise river road roast robe robin robot rock rocket roll roof room root rope rose rough
round route row royal rub ruby rug rule run rust sad saddle safe sage sail salad salt sand sauce
saw scale scarf scene school score scout screen screw sea seal seat seed sell send sense serve
seven shade shadow shake shape share shark sharp shed sheep sheet shelf shell shield shift shine
ship shirt shoe shop shore short show shy side sign silk silver simple sing sink sip sister six
size skate sketch ski skill skin skirt sky slate sleep slice slide slim slope slow small smart
smell smile smoke snack snail snake snow soap sock sofa soft soil solar solid song soon sound soup
south space spare spark speak speed spell spice spider spin spoon sport spot spray spring spy
square squid stable staff stage stair stamp stand star start state steam steel stem step stick
still stone stool store storm story stove straw stream street string strip strong studio study
sugar suit summer sun super swan sweet swim swing sword syrup table tail talk tall tame tank tape
task taste tea teach team tear tent term test thank theme thick thin think three throw thumb
thunder ticket tide tie tiger tile time tiny tip tire title toad toast today toe tomato tone tongue
tool tooth top torch total touch towel tower town toy track trade trail train trap tray tree trend
trial tribe trick trip truck true trunk trust truth tub tulip tuna tune tunnel turn turtle twin
twist uncle under union unit upper urban urge use usual vacuum valley value van vase vault vein
velvet verb verse vest video view villa vine violet violin visit vital voice volume vote wage wagon
waist wait wake walk wall walnut want warm wash wasp watch water wave wax way weak wealth weave web
week weigh well west whale wheat wheel whip white whole wide wife wild willow win wind window wine
wing winter wire wise wish witch wolf woman wonder wood wool word work world worm worth wrap wrist
write yacht yard yarn year yellow yes yoga yogurt young youth zebra zero zest zinc zip zone zoo
`.trim().split(/\s+/);

const WORD_SET: ReadonlySet<string> = new Set(WORDS);
