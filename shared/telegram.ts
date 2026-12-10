// Telegram alerts: a bot (made with @BotFather) writes to one chat. The bot's
// token is kept as the alert address, https://api.telegram.org/bot<token>, so
// "no address = alerts off" works the same for every format.

export const TELEGRAM_API = 'https://api.telegram.org';

/** A bot token as @BotFather gives it: the bot's number, a colon and a secret. */
export const TELEGRAM_TOKEN = /^\d{1,20}:[A-Za-z0-9_-]{20,80}$/;

/** A chat: a user or group number (groups are negative), or a public channel's @name. */
export const TELEGRAM_CHAT = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

export const telegramUrl = (token: string) => `${TELEGRAM_API}/bot${token}`;

/** The bot token in a saved Telegram alert address, or '' if it isn't one. */
export function telegramToken(url: string | null): string {
  const prefix = `${TELEGRAM_API}/bot`;
  if (!url?.startsWith(prefix)) return '';
  const token = url.slice(prefix.length);
  return TELEGRAM_TOKEN.test(token) ? token : '';
}
