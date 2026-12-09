/**
 * `pnpm seed:consult` — DEVELOPMENT ONLY demo data for the consultation add-on.
 *   - 8 demo astrologers (isDemo: true, hidden from the website in production), all with one dev password
 *   - optional: `-- --phone 98xxxxxxxx` gives that devotee a ₹500 wallet (idempotent ledger entry)
 *   - `-- --remove` deletes the demo astrologers again (only those without consultations)
 * Never runs with NODE_ENV=production. Existing data is not modified.
 */
import bcrypt from "bcryptjs";
import { env } from "../config/env.js";
import { connectDB, disconnectDB } from "../config/db.js";
import { Astrologer, ConsultSession, User } from "../models/index.js";
import { DEFAULT_CONSULT } from "../services/consultSettings.js";
import { move } from "../services/wallet.js";
import { slugify } from "../utils/helpers.js";

if (env.isProd) {
  console.error("✖ seed:consult is for development only (NODE_ENV=production).");
  process.exit(1);
}

const args = process.argv.slice(2);
const arg = (k) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? (args[i + 1] ?? true) : undefined;
};

const DEV_PASSWORD = "Jyotish@2026";
const SEED = [
  ["Pt. Debashis Bhattacharya", "Male", ["Vedic", "KP System", "Prashna"], ["Bengali", "Hindi", "English"], 18, "Kolkata", [25, 30, 40], "Vedic & KP astrologer guiding families on career, marriage and health for nearly two decades."],
  ["Acharya Ritu Sharma", "Female", ["Tarot", "Numerology"], ["Hindi", "English"], 9, "New Delhi", [20, 25, 35], "Tarot reader and numerologist known for clear, practical guidance on relationships and work."],
  ["Jyotishi Sumana Chakraborty", "Female", ["Vedic", "Palmistry"], ["Bengali", "English"], 12, "Howrah", [18, 22, 30], "Reads birth charts and palms with a calm, compassionate approach."],
  ["Pt. Anirban Ganguly", "Male", ["Vastu", "Vedic", "Muhurta"], ["Bengali", "Hindi"], 22, "Nabadwip", [30, 35, 45], "Traditional pandit from Nabadwip; specialist in Vastu and auspicious muhurta."],
  ["Dr. Meera Iyer", "Female", ["Nadi", "Vedic"], ["English", "Tamil", "Hindi"], 15, "Chennai", [35, 40, 55], "Nadi and Vedic astrologer with a research background in classical texts."],
  ["Swami Prakash Mishra", "Male", ["Lal Kitab", "Vedic"], ["Hindi"], 25, "Varanasi", [28, 32, 0], "Lal Kitab remedies and Vedic guidance from the ghats of Kashi."],
  ["Tanushree Das", "Female", ["Tarot", "Face Reading"], ["Bengali", "English", "Hindi"], 6, "Siliguri", [12, 15, 22], "Young tarot reader focused on love, studies and confidence."],
  ["Pt. Rajib Goswami", "Male", ["KP System", "Prashna", "Gemology"], ["Bengali", "Assamese"], 14, "Guwahati", [22, 26, 0], "KP and Prashna expert; recommends gemstones only when truly needed."],
];

async function run() {
  await connectDB();

  if (arg("remove")) {
    const demo = await Astrologer.find({ isDemo: true }, { _id: 1, name: 1 }).lean();
    for (const a of demo) {
      if (await ConsultSession.exists({ astrologer: a._id })) console.log(`  · kept ${a.name} (has consultations)`);
      else await Astrologer.deleteOne({ _id: a._id });
    }
    console.log("✔ Demo astrologers removed");
    return;
  }

  const hash = await bcrypt.hash(DEV_PASSWORD, 12);
  let created = 0;
  for (const [i, [name, gender, skills, languages, exp, city, rates, bio]] of SEED.entries()) {
    const phone = `90000000${String(i + 10).padStart(2, "0")}`;
    if (await Astrologer.exists({ phone })) continue;
    await Astrologer.create({
      name,
      slug: slugify(name.replace(/^(pt|dr|acharya|jyotishi|swami)\.?\s+/i, "")),
      gender,
      shortBio: bio,
      about: bio,
      skills,
      languages,
      experienceYears: exp,
      city,
      phone,
      email: `astro${i + 1}@rudrajyoti.test`,
      passwordHash: hash,
      mustChangePassword: false,
      channels: { chat: { enabled: true, rate: rates[0] }, audio: { enabled: rates[1] > 0, rate: rates[1] }, video: { enabled: rates[2] > 0, rate: rates[2] } },
      commissionPercent: DEFAULT_CONSULT.defaultCommissionPercent,
      verified: i < 6,
      featured: i < 3,
      sortOrder: i,
      isDemo: true,
    });
    created++;
    console.log(`  + ${name.padEnd(30)} login ${phone} / ${DEV_PASSWORD}`);
  }
  console.log(created ? `✔ ${created} demo astrologers created (password: ${DEV_PASSWORD})` : "✔ Demo astrologers already exist");

  const phone = arg("phone");
  if (phone && phone !== true) {
    const user = await User.findOne({ phone: String(phone).replace(/\D/g, "").slice(-10) });
    if (!user) console.log(`  ! No devotee with phone ${phone} — sign in on the website once, then run again`);
    else {
      const r = await move({ ownerType: "User", owner: user._id, type: "credit", reason: "admin_adjust", amount: 500, key: `seed:wallet:${user._id}`, note: "Demo wallet balance (development)" });
      console.log(r.duplicate ? `✔ Demo wallet was already credited (balance ₹${r.balance})` : `✔ ₹500 added to ${user.phone} (balance ₹${r.balance})`);
    }
  }
}

run()
  .catch((err) => {
    console.error("✖ seed:consult failed:", err.message);
    process.exitCode = 1;
  })
  .finally(() => disconnectDB());
