import { Global, Module } from '@nestjs/common';
import { TelegramPoller } from './poller.service.js';
import { TelegramApi } from './telegram-api.service.js';
import { TokenVault } from './token-vault.service.js';

@Global()
@Module({
  providers: [TelegramApi, TokenVault, TelegramPoller],
  exports: [TelegramApi, TokenVault, TelegramPoller],
})
export class TelegramModule {}
