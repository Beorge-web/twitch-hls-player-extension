import { MainWorldController } from "./controller";
import { TwitchInterceptor } from "./twitch-interceptor";

const INIT_FLAG = "__TWITCH_HLS_PLAYER_INITIALIZED__";

function bootstrap(): void {
  const win = window as unknown as Record<string, unknown>;
  if (win[INIT_FLAG]) return;
  win[INIT_FLAG] = true;

  // Install fetch interceptor synchronously at document_start BEFORE Twitch boots
  const interceptor = new TwitchInterceptor();
  interceptor.install();

  const controller = new MainWorldController(interceptor);
  controller.start();
}

bootstrap();
