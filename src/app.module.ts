import { Module } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { AppService } from '@/app.service';

import { EvmService } from '@/services/evm.service';
import { DataService } from '@/services/data.service';
import { TwitterService } from '@/services/twitter.service';
import { ImageService } from '@/services/image.service';
import { CollectionService } from '@/services/collection.service';
import { UtilService } from '@/services/util.service';
import { OrdSessionService } from '@/services/ord-session.service';
import { OrdEscrowService } from '@/services/ord-escrow.service';
import { OrdSalesService } from '@/services/ord-sales.service';
import { SaleHistoryService } from '@/services/sale-history.service';

@Module({
  imports: [
    CacheModule.register({
      ttl: 24 * 60 * 60 * 1000,
    }),
  ],
  controllers: [],
  providers: [
    AppService,
    EvmService,
    DataService,
    TwitterService,
    ImageService,
    CollectionService,
    UtilService,
    SaleHistoryService,
    OrdSalesService,
    OrdSessionService,
    OrdEscrowService,
  ],
})
export class AppModule {}

