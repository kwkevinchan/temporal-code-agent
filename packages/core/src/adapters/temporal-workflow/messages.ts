import { defineQuery, defineUpdate } from '@temporalio/workflow';
import type {
  HumanAnswer,
  PendingQuestion,
  PendingReauth,
  ReauthUpdate,
  StopRun,
  UpdateAck,
} from '../../usecases/code-agent/waitLoop';

export const humanAnswer = defineUpdate<UpdateAck, [HumanAnswer]>('humanAnswer');
export const stopRun = defineUpdate<UpdateAck, [StopRun?]>('stopRun');
export const pendingQuestion = defineQuery<PendingQuestion | undefined>('pendingQuestion');
export const reauth = defineUpdate<UpdateAck, [ReauthUpdate]>('reauth');
export const pendingReauth = defineQuery<PendingReauth | undefined>('pendingReauth');
