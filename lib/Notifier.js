process.env.NTBA_FIX_350 = "1";
const TelegramBot = require("node-telegram-bot-api");
const config = require("./config");

class Notifier {
  constructor() {
    this.bot = null;
    this.chatId = config.telegram.chatId;

    if (config.telegram.botToken && this.chatId) {
      this.bot = new TelegramBot(config.telegram.botToken);
      console.log("[OK] Telegram bot configured");
    } else {
      console.log("[WARN] Telegram not configured — skipping notifications");
    }
  }

  async send(text) {
    console.log(`[TG] ${text}`);
    if (!this.bot) return;
    try {
      await this.bot.sendMessage(this.chatId, text);
    } catch (err) {
      console.error(`[TG ERR] ${err.message}`);
    }
  }

  async sendPhoto(imagePath, caption) {
    console.log(`[TG] Photo: ${imagePath}`);
    if (!this.bot) return;
    try {
      await this.bot.sendPhoto(this.chatId, imagePath, { caption });
    } catch (err) {
      console.error(`[TG ERR] sendPhoto: ${err.message}`);
    }
  }

  sendError(message) {
    if (!this.bot || !this.chatId) return;
    this.bot.sendMessage(this.chatId, `⚠️ ${message.substring(0, 500)}`).catch(() => {});
  }
}

module.exports = Notifier;
