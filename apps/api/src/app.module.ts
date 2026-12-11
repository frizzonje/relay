import { Module, type DynamicModule } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthController } from './auth/auth.controller';
import { DevicesController } from './identity/devices.controller';
import { IdentityController } from './identity/identity.controller';
import { IdentityService } from './identity/identity.service';
import { OwnerController } from './identity/owner.controller';
import { OwnerService } from './identity/owner.service';
import { PairingService } from './identity/pairing.service';
import { PrefsService } from './identity/prefs.service';
import { PruneService } from './identity/prune.service';
import { ReadsService } from './identity/reads.service';
import { RolesService } from './identity/roles.service';
import { ConfigController } from './config.controller';
import { BugReportsController } from './bug-reports.controller';
import { HealthController } from './health.controller';
import { MetricsController } from './metrics.controller';
import { UploadController } from './uploads/upload.controller';
import { SignalingGateway } from './gateway/signaling.gateway';
import { ChatService } from './gateway/chat/chat.service';
import { MentionsService } from './gateway/chat/mentions.service';
import { PinsService } from './gateway/chat/pins.service';
import { DmService } from './gateway/dm/dm.service';
import { RegistryService } from './gateway/registry/registry.service';
import { MetricsService } from './metrics';
import { RetentionService } from './db/retention.service';
import { AuditService } from './settings/audit.service';
import { OverviewService } from './settings/overview.service';
import { SettingsService } from './settings/settings.service';
import { UploadsService } from './uploads/uploads.service';

/**
 * Модуль собирается вокруг уже открытой базы, а не открывает её сам.
 *
 * Порядок здесь — не вкусовщина: соединение и миграции обязаны отработать ДО
 * того, как поднимется хоть один провайдер, иначе первый же сокет придёт в
 * полусхему. Поэтому DataSource приходит снаружи готовым (см. `main.ts`), а
 * модуль его только раздаёт.
 */
@Module({})
export class AppModule {
  static withDatabase(db: DataSource): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        AuthController,
        IdentityController,
        DevicesController,
        OwnerController,
        ConfigController,
        BugReportsController,
        HealthController,
        MetricsController,
        UploadController,
      ],
      providers: [
        { provide: DataSource, useValue: db },
        SignalingGateway,
        ChatService,
        PinsService,
        MentionsService,
        DmService,
        IdentityService,
        OwnerService,
        PairingService,
        RolesService,
        ReadsService,
        PrefsService,
        RegistryService,
        MetricsService,
        RetentionService,
        PruneService,
        SettingsService,
        AuditService,
        OverviewService,
        UploadsService,
      ],
    };
  }
}
