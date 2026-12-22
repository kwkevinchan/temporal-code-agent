import { defineQuery, defineSignal, defineUpdate } from '@temporalio/workflow';
import type {
  AddStepInput,
  AddStepResult,
  AppendMessageInput,
  AppendMessageResult,
  ApproveStepInput,
  ApproveStepResult,
  DelegationStatusSnapshot,
  QuotaReleaseSignal,
  QuotaRequestSignal,
  QuotaSlotGrantedSignal,
  StopDelegationInput,
  StopDelegationResult,
  UserQuotaState,
} from '../../domain/delegation/types';
import type {
  HumanAnswer,
  PendingQuestion,
  PendingReauth,
  ReauthUpdate,
  StopRun,
  UpdateAck,
} from '../../usecases/code-agent/waitLoop';

// Code agent workflow

export const humanAnswer = defineUpdate<UpdateAck, [HumanAnswer]>('humanAnswer');
export const stopRun = defineUpdate<UpdateAck, [StopRun?]>('stopRun');
export const pendingQuestion = defineQuery<PendingQuestion | undefined>('pendingQuestion');
export const reauth = defineUpdate<UpdateAck, [ReauthUpdate]>('reauth');
export const pendingReauth = defineQuery<PendingReauth | undefined>('pendingReauth');

// Delegation workflow

export const approveStep = defineUpdate<ApproveStepResult, [ApproveStepInput]>('approveStep');
export const addStep = defineUpdate<AddStepResult, [AddStepInput]>('addStep');
export const appendMessage = defineUpdate<AppendMessageResult, [AppendMessageInput]>('appendMessage');
export const stopDelegation = defineUpdate<StopDelegationResult, [StopDelegationInput]>('stopDelegation');
export const delegationStatus = defineQuery<DelegationStatusSnapshot>('delegationStatus');
export const quotaSlotGranted = defineSignal<[QuotaSlotGrantedSignal]>('quotaSlotGranted');

// Per-user quota workflow

export const requestQuotaSlot = defineSignal<[QuotaRequestSignal]>('requestQuotaSlot');
export const releaseQuotaSlot = defineSignal<[QuotaReleaseSignal]>('releaseQuotaSlot');
export const cancelQuotaRequest = defineSignal<[QuotaReleaseSignal]>('cancelQuotaRequest');
export const quotaState = defineQuery<UserQuotaState>('quotaState');
