/** Admin → Astrology → Consult Settings (ASTROLOGER_CONSULT_PROMPT.md §3). Stored as Setting "consultation". */
import { getSetting, setSetting } from "./settings.js";

export const DEFAULT_CONSULT = {
  consultationsEnabled: true,
  minMinutesToStart: 5,
  ringTimeoutSec: 60,
  lowBalanceWarnMinutes: 1,
  disconnectGraceSec: 90,
  astrologerEarlyDropRefundSec: 60,
  /** Calls: both sides must join the Agora channel within this time after accept, else the session fails (no charge). */
  callConnectTimeoutSec: 45,
  rechargePacks: [
    { amount: 100, bonusPercent: 0, popular: false },
    { amount: 200, bonusPercent: 0, popular: false },
    { amount: 500, bonusPercent: 0, popular: true },
    { amount: 1000, bonusPercent: 5, popular: false },
    { amount: 2000, bonusPercent: 10, popular: false },
    { amount: 5000, bonusPercent: 15, popular: false },
  ],
  customRechargeMin: 50,
  customRechargeMax: 50_000,
  gstOnRechargePercent: 18,
  defaultCommissionPercent: 40,
  minPayout: 500,
  chatImageMaxMB: 5,
  maskContactsInChat: true,
};

export const getConsultSettings = () => getSetting("consultation", DEFAULT_CONSULT);
export const saveConsultSettings = (value) => setSetting("consultation", value);

/** The parts the website may see (`GET /consult/config`). */
export async function publicConsultConfig() {
  const s = await getConsultSettings();
  return {
    enabled: s.consultationsEnabled,
    minMinutesToStart: s.minMinutesToStart,
    ringTimeoutSec: s.ringTimeoutSec,
    lowBalanceWarnMinutes: s.lowBalanceWarnMinutes,
    rechargePacks: s.rechargePacks,
    customRechargeMin: s.customRechargeMin,
    customRechargeMax: s.customRechargeMax,
    gstOnRechargePercent: s.gstOnRechargePercent,
    chatImageMaxMB: s.chatImageMaxMB,
  };
}

/** The parts the astrologer app needs. */
export async function astroAppSettings() {
  const s = await getConsultSettings();
  return {
    ringTimeoutSec: s.ringTimeoutSec,
    minPayout: s.minPayout,
    chatImageMaxMB: s.chatImageMaxMB,
    lowBalanceWarnMinutes: s.lowBalanceWarnMinutes,
    maskContactsInChat: s.maskContactsInChat,
    astrologerEarlyDropRefundSec: s.astrologerEarlyDropRefundSec,
  };
}

/** Recharge price breakdown — the only place GST and bonus are computed. */
export function rechargeQuote(s, amount) {
  const pack = s.rechargePacks.find((p) => p.amount === amount);
  const bonus = pack ? Math.floor((amount * (pack.bonusPercent || 0)) / 100) : 0;
  const gst = Math.round((amount * (s.gstOnRechargePercent || 0)) / 100);
  return { amount, bonus, gst, payable: amount + gst };
}
