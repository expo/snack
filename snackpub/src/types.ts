import { type createClient } from 'redis';

export interface ServerToClientEvents {
  message: (data: { channel: string; message: object; sender: string }) => void;
  joinChannel: (data: { channel: string; sender: string }) => void;
  leaveChannel: (data: { channel: string; sender: string }) => void;
  terminate: (reason: string) => void;
}

export interface ClientToServerEvents {
  message: (data: { channel: string; message: object; sender: string }) => void;
  subscribeChannel: (data: { channel: string; sender: string }) => void;
  unsubscribeChannel: (data: { channel: string; sender: string }) => void;
}

export type InterServerEvents = Record<string, never>;

export interface SocketData {
  deviceId: string;
}

export type RedisClientType = ReturnType<typeof createClient>;
export type NullableRedisClientType = RedisClientType | null;
