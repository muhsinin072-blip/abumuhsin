import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Flag,
  LayoutGrid,
  Lock,
  Maximize2,
  ShieldAlert,
} from 'lucide-react';
import { apiFetch } from '../../lib/api';
import type {
  StartExamResponse,
  StudentExamStatusResponse,
  StudentQuestionsRangeResponse,
} from '../../lib/api';
import type {
  AuthUser,
  ExamSession,
  ExamSessionStatus,
  SanitizedQuestion,
  ViolationType,
} from '../../types/cbt';
import { LiveClockDate } from '../LiveClockDate';

interface ExamRoomProps {
  user: AuthUser;
  schoolName: string;
  schoolLogo?: string;
  initialData: StartExamResponse;
  onExitToDashboard: () => void;
  onForceLogout: () => void;
}

interface FinishResponse {
  status: ExamSessionStatus;
  finishedAt: string;
  showScoreAfterFinish: boolean;
  result: {
    pgCorrect: number;
    pgTotal: number;
    pgScore: number;
    finalScore: number;
    kkm: number;
    hasEssay: boolean;
  } | null;
}

interface CachedQuestionsPayload {
  sessionId: string;
  totalQuestions: number;
  byIndex: Record<number, SanitizedQuestion>;
}

interface CachedAnswersPayload {
  sessionId: string;
  answers: ExamSession['answers'];
  unsyncedIds: string[];
  currentIdx?: number;
}

const BATCH_SIZE = 10;

function readQuestionsCache(storageKey: string, sessionId: string): CachedQuestionsPayload | null {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedQuestionsPayload;
    if (!parsed || parsed.sessionId !== sessionId || typeof parsed.byIndex !== 'object') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeQuestionsCache(storageKey: string, payload: CachedQuestionsPayload): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

function readAnswersCache(storageKey: string, sessionId: string): CachedAnswersPayload | null {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedAnswersPayload;
    if (!parsed || parsed.sessionId !== sessionId || typeof parsed.answers !== 'object') {
      return null;
    }
    return {
      sessionId,
      answers: parsed.answers || {},
      unsyncedIds: Array.isArray(parsed.unsyncedIds) ? parsed.unsyncedIds : [],
      currentIdx: typeof parsed.currentIdx === 'number' ? parsed.currentIdx : undefined,
    };
  } catch {
    return null;
  }
}

function writeAnswersCache(storageKey: string, payload: CachedAnswersPayload): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

export const ExamRoom: React.FC<ExamRoomProps> = ({
  user,
  schoolName,
  schoolLogo,
  initialData,
  onExitToDashboard,
  onForceLogout,
}) => {
  const [exam] = useState(initialData.exam);
  const [sessionId] = useState(initialData.session.id);

  // Strict per-specification localStorage keys
  const questionCacheKey = `soal_${exam.bankId}`;
  const answerCacheKey = `jawaban_${exam.id}`;

  const [totalQuestions, setTotalQuestions] = useState<number>(() => {
    const cachedQ = readQuestionsCache(questionCacheKey, initialData.session.id);
    return Math.max(initialData.session.totalQuestions || 0, cachedQ?.totalQuestions || 0);
  });

  const [questionsByIdx, setQuestionsByIdx] = useState<Record<number, SanitizedQuestion>>(() => {
    const cachedQ = readQuestionsCache(questionCacheKey, initialData.session.id);
    return cachedQ?.byIndex || {};
  });

  const [loadingBatch, setLoadingBatch] = useState(false);
  const [batchError, setBatchError] = useState('');
  const [status, setStatus] = useState<ExamSessionStatus>(initialData.session.status);
  const [endedByTeacher, setEndedByTeacher] = useState(false);

  const initialDeadlineIso = useMemo(() => {
    const startMs = Date.parse(initialData.session.startedAt);
    const extraMin = Math.max(0, initialData.session.extraMinutes || 0);
    if (Number.isFinite(startMs) && exam.durationMinutes > 0) {
      return new Date(startMs + (exam.durationMinutes + extraMin) * 60_000).toISOString();
    }
    return initialData.session.endsAt;
  }, [exam.durationMinutes, initialData.session.endsAt, initialData.session.extraMinutes, initialData.session.startedAt]);

  const [endsAt, setEndsAt] = useState<string>(initialDeadlineIso);

  const [answers, setAnswers] = useState<ExamSession['answers']>(() => {
    const serverAnswers = initialData.session.answers || {};
    if (initialData.session.status === 'SELESAI') {
      return serverAnswers;
    }
    const cached = readAnswersCache(answerCacheKey, initialData.session.id);
    if (!cached) return serverAnswers;
    const merged: ExamSession['answers'] = { ...serverAnswers };
    for (const [qId, rec] of Object.entries(cached.answers)) {
      if (!rec) continue;
      const srv = merged[qId];
      if (!srv || !srv.updatedAt || (rec.updatedAt && rec.updatedAt >= srv.updatedAt)) {
        merged[qId] = rec;
      }
    }
    return merged;
  });

  const [currentIdx, setCurrentIdx] = useState<number>(() => {
    if (initialData.session.status !== 'SELESAI') {
      const cached = readAnswersCache(answerCacheKey, initialData.session.id);
      if (typeof cached?.currentIdx === 'number' && cached.currentIdx >= 0) {
        return cached.currentIdx;
      }
    }
    return initialData.session.currentQuestionIndex || 0;
  });

  const [violationCount, setViolationCount] = useState(initialData.session.violationCount || 0);
  const [blockReason, setBlockReason] = useState(initialData.session.lastViolationReason || '');
  const [warningToast, setWarningToast] = useState<string>('');

  const clockOffsetMsRef = useRef<number>(
    initialData.serverNow && !Number.isNaN(Date.parse(initialData.serverNow))
      ? new Date(initialData.serverNow).getTime() - Date.now()
      : 0
  );

  const [remainingSeconds, setRemainingSeconds] = useState<number>(() =>
    Math.max(
      0,
      Math.floor(
        (new Date(initialDeadlineIso).getTime() -
          (Date.now() +
            (initialData.serverNow && !Number.isNaN(Date.parse(initialData.serverNow))
              ? new Date(initialData.serverNow).getTime() - Date.now()
              : 0))) /
          1000
      )
    )
  );

  const [fontSize, setFontSize] = useState<'sm' | 'md' | 'lg'>('md');
  const [showMobileGrid, setShowMobileGrid] = useState(false);
  const [confirmFinishOpen, setConfirmFinishOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [finishSummary, setFinishSummary] = useState<FinishResponse | null>(null);
  const [savingIndicator, setSavingIndicator] = useState<'idle' | 'saving' | 'saved' | 'local'>(() => {
    const cached = readAnswersCache(answerCacheKey, initialData.session.id);
    return cached && cached.unsyncedIds.length > 0 ? 'local' : 'idle';
  });
  const [isFullscreen, setIsFullscreen] = useState<boolean>(Boolean(document.fullscreenElement));

  const lastViolationStamp = useRef<number>(0);
  const currentIdxRef = useRef<number>(currentIdx);
  const endsAtRef = useRef<string>(endsAt);
  const statusRef = useRef<ExamSessionStatus>(status);
  const answersRef = useRef(answers);
  const questionsByIdxRef = useRef(questionsByIdx);
  const totalQuestionsRef = useRef(totalQuestions);
  const unsyncedIdsRef = useRef<Set<string>>(
    new Set(
      (() => {
        if (initialData.session.status === 'SELESAI') return [];
        const cached = readAnswersCache(answerCacheKey, initialData.session.id);
        if (!cached) return [];
        const ids = new Set<string>(cached.unsyncedIds);
        for (const [qId, rec] of Object.entries(cached.answers)) {
          const srv = initialData.session.answers?.[qId];
          if (!srv || !srv.updatedAt || (rec?.updatedAt && rec.updatedAt > srv.updatedAt)) {
            ids.add(qId);
          }
        }
        return Array.from(ids);
      })()
    )
  );
  const inFlightBatchesRef = useRef<Map<number, Promise<void>>>(new Map());
  const syncInFlightRef = useRef<Promise<void> | null>(null);
  const unmountedRef = useRef<boolean>(false);

  currentIdxRef.current = currentIdx;
  endsAtRef.current = endsAt;
  statusRef.current = status;
  answersRef.current = answers;
  questionsByIdxRef.current = questionsByIdx;
  totalQuestionsRef.current = totalQuestions;

  const clearExamLocalStorage = useCallback(() => {
    unsyncedIdsRef.current.clear();
    try {
      window.localStorage.removeItem(answerCacheKey);
      window.localStorage.removeItem(questionCacheKey);
    } catch {
      // ignore storage errors
    }
  }, [answerCacheKey, questionCacheKey]);

  const persistAnswersLocally = useCallback(
    (nextAnswers: ExamSession['answers'], nextIdx = currentIdxRef.current) => {
      writeAnswersCache(answerCacheKey, {
        sessionId,
        answers: nextAnswers,
        unsyncedIds: Array.from(unsyncedIdsRef.current),
        currentIdx: nextIdx,
      });
    },
    [answerCacheKey, sessionId]
  );

  // Batch-load 10 questions at a time from localStorage (`soal_[paket_id]`) first, then backend `.range()`
  const ensureBatchForIndex = useCallback(
    async (targetIdx: number): Promise<void> => {
      const batchStart = Math.floor(Math.max(0, targetIdx) / BATCH_SIZE) * BATCH_SIZE;
      const total = totalQuestionsRef.current;
      const expectedEnd = total > 0 ? Math.min(batchStart + BATCH_SIZE - 1, total - 1) : batchStart + BATCH_SIZE - 1;

      const hasBatchInMemory = (map: Record<number, SanitizedQuestion>) => {
        if (total > 0) {
          for (let i = batchStart; i <= expectedEnd; i++) {
            if (!map[i]) return false;
          }
          return true;
        }
        return Boolean(map[batchStart]);
      };

      if (hasBatchInMemory(questionsByIdxRef.current)) {
        setBatchError('');
        return;
      }

      // Check localStorage (`soal_[paket_id]`) before touching the server
      const cached = readQuestionsCache(questionCacheKey, sessionId);
      if (cached && hasBatchInMemory(cached.byIndex)) {
        setQuestionsByIdx((prev) => ({ ...cached.byIndex, ...prev }));
        if (cached.totalQuestions > 0 && cached.totalQuestions !== totalQuestionsRef.current) {
          setTotalQuestions(cached.totalQuestions);
        }
        setBatchError('');
        return;
      }

      const existingPromise = inFlightBatchesRef.current.get(batchStart);
      if (existingPromise) {
        return existingPromise;
      }

      const fetchPromise = (async () => {
        setLoadingBatch(true);
        setBatchError('');
        try {
          const res = await apiFetch<StudentQuestionsRangeResponse>(
            `/api/student/sessions/${sessionId}/questions?offset=${batchStart}&limit=${BATCH_SIZE}`
          );
          if (unmountedRef.current) return;

          const nextTotal = res.totalQuestions || totalQuestionsRef.current;
          if (nextTotal > 0) {
            setTotalQuestions(nextTotal);
          }

          setQuestionsByIdx((prev) => {
            const merged: Record<number, SanitizedQuestion> = { ...prev };
            res.questions.forEach((q, i) => {
              const idx = q.displayNumber ? q.displayNumber - 1 : batchStart + i;
              merged[idx] = q;
            });
            writeQuestionsCache(questionCacheKey, {
              sessionId,
              totalQuestions: nextTotal,
              byIndex: merged,
            });
            return merged;
          });
        } catch (err) {
          if (!unmountedRef.current) {
            setBatchError(
              err instanceof Error ? err.message : 'Gagal memuat batch soal dari server. Coba muat ulang.'
            );
          }
        } finally {
          inFlightBatchesRef.current.delete(batchStart);
          if (!unmountedRef.current && inFlightBatchesRef.current.size === 0) {
            setLoadingBatch(false);
          }
        }
      })();

      inFlightBatchesRef.current.set(batchStart, fetchPromise);
      return fetchPromise;
    },
    [questionCacheKey, sessionId]
  );

  // Sync currently unsynced answers in 1x POST (triggered only when moving to next/another 10-question batch)
  const syncUnsyncedBatch = useCallback(
    async (nextQuestionIndex?: number): Promise<void> => {
      if (statusRef.current !== 'SEDANG_UJIAN') return;
      if (unsyncedIdsRef.current.size === 0) return;

      if (syncInFlightRef.current) {
        await syncInFlightRef.current;
      }
      if (unsyncedIdsRef.current.size === 0 || statusRef.current !== 'SEDANG_UJIAN') return;

      const snapshotEntries: {
        questionId: string;
        answer: string;
        isDoubtful: boolean;
        updatedAt: string;
      }[] = [];

      for (const qId of unsyncedIdsRef.current) {
        const rec = answersRef.current[qId];
        if (!rec) continue;
        snapshotEntries.push({
          questionId: qId,
          answer: typeof rec.answer === 'string' ? rec.answer : '',
          isDoubtful: Boolean(rec.isDoubtful),
          updatedAt: rec.updatedAt || new Date().toISOString(),
        });
      }

      if (snapshotEntries.length === 0) {
        unsyncedIdsRef.current.clear();
        persistAnswersLocally(answersRef.current);
        return;
      }

      const answersBatch: Record<
        string,
        { questionId: string; answer: string; isDoubtful: boolean; updatedAt: string }
      > = {};
      for (const item of snapshotEntries) {
        answersBatch[item.questionId] = item;
      }

      const run = (async () => {
        setSavingIndicator('saving');
        try {
          await apiFetch(`/api/student/sessions/${sessionId}/answer`, {
            method: 'POST',
            body: JSON.stringify({
              answers: answersBatch,
              currentQuestionIndex: nextQuestionIndex ?? currentIdxRef.current,
            }),
          });
          for (const item of snapshotEntries) {
            const latest = answersRef.current[item.questionId];
            if (!latest || latest.updatedAt === item.updatedAt) {
              unsyncedIdsRef.current.delete(item.questionId);
            }
          }
          persistAnswersLocally(answersRef.current, nextQuestionIndex ?? currentIdxRef.current);
          if (!unmountedRef.current) {
            setSavingIndicator(unsyncedIdsRef.current.size === 0 ? 'saved' : 'local');
          }
        } catch {
          // Keep unsyncedIds intact in localStorage so nothing is ever lost; retried on next batch or Finish
          if (!unmountedRef.current) {
            setSavingIndicator('local');
          }
        }
      })().finally(() => {
        syncInFlightRef.current = null;
      });

      syncInFlightRef.current = run;
      return run;
    },
    [persistAnswersLocally, sessionId]
  );

  // Initial mount setup: sync merged answers into localStorage & ensure initial 10-question batch
  useEffect(() => {
    unmountedRef.current = false;
    if (initialData.session.status === 'SELESAI') {
      clearExamLocalStorage();
      return () => {
        unmountedRef.current = true;
      };
    }

    persistAnswersLocally(answersRef.current, currentIdxRef.current);
    void ensureBatchForIndex(currentIdxRef.current);

    return () => {
      unmountedRef.current = true;
    };
  }, [clearExamLocalStorage, ensureBatchForIndex, initialData.session.status, persistAnswersLocally]);

  const navigateToQuestion = useCallback(
    (nextIdx: number) => {
      const maxIdx = Math.max(0, totalQuestionsRef.current - 1);
      const clampedIdx = Math.max(0, Math.min(maxIdx, nextIdx));
      const prevBatch = Math.floor(currentIdxRef.current / BATCH_SIZE);
      const nextBatch = Math.floor(clampedIdx / BATCH_SIZE);

      setCurrentIdx(clampedIdx);
      persistAnswersLocally(answersRef.current, clampedIdx);

      // Requirement 2a: Only send answers to backend when moving to another 10-question batch (1x batch insert)
      if (nextBatch !== prevBatch && unsyncedIdsRef.current.size > 0) {
        void syncUnsyncedBatch(clampedIdx);
      }

      // Requirement 1: Load 10 questions for target batch (uses localStorage `soal_[paket_id]` if already cached)
      void ensureBatchForIndex(clampedIdx);
    },
    [ensureBatchForIndex, persistAnswersLocally, syncUnsyncedBatch]
  );

  const currentQuestion = questionsByIdx[currentIdx];
  const currentAnswer = currentQuestion ? answers[currentQuestion.id]?.answer || '' : '';
  const currentDoubtful = currentQuestion ? Boolean(answers[currentQuestion.id]?.isDoubtful) : false;

  const answeredCount = useMemo(
    () =>
      Object.values(answers).filter((rec) => {
        const val = rec?.answer;
        return typeof val === 'string' && val.trim().length > 0;
      }).length,
    [answers]
  );

  const doubtfulCount = useMemo(
    () => Object.values(answers).filter((rec) => Boolean(rec?.isDoubtful)).length,
    [answers]
  );

  // Requirement 2b: On Finish, send ALL remaining local answers in 1x request
  const handleFinishExam = useCallback(
    async (triggeredByTeacher = false) => {
      if (submitting || statusRef.current === 'SELESAI') return;
      setSubmitting(true);
      try {
        const latestLocal = readAnswersCache(answerCacheKey, sessionId);
        const mergedSource: ExamSession['answers'] = { ...answersRef.current };
        if (latestLocal?.answers) {
          for (const [qId, rec] of Object.entries(latestLocal.answers)) {
            if (!rec) continue;
            const cur = mergedSource[qId];
            if (!cur || !cur.updatedAt || (rec.updatedAt && rec.updatedAt >= cur.updatedAt)) {
              mergedSource[qId] = rec;
            }
          }
        }

        const mergedSnapshot: Record<
          string,
          { questionId: string; answer: string; isDoubtful: boolean; updatedAt: string }
        > = {};

        for (const [qId, rec] of Object.entries(mergedSource)) {
          if (!rec) continue;
          mergedSnapshot[qId] = {
            questionId: qId,
            answer: typeof rec.answer === 'string' ? rec.answer : '',
            isDoubtful: Boolean(rec.isDoubtful),
            updatedAt: rec.updatedAt || new Date().toISOString(),
          };
        }

        const res = await apiFetch<FinishResponse>(`/api/student/sessions/${sessionId}/finish`, {
          method: 'POST',
          body: JSON.stringify({ answers: mergedSnapshot }),
        });

        clearExamLocalStorage();
        setStatus('SELESAI');
        setFinishSummary(res);
        setConfirmFinishOpen(false);
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => undefined);
        }
      } catch (err) {
        if (triggeredByTeacher) {
          // Even if deadline check or prior proctor finish triggers 403/409, ensure teacher-ended screen stays locked cleanly
          clearExamLocalStorage();
          setStatus('SELESAI');
          setFinishSummary({
            status: 'SELESAI',
            finishedAt: new Date().toISOString(),
            showScoreAfterFinish: false,
            result: null,
          });
          setConfirmFinishOpen(false);
          if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => undefined);
          }
        } else {
          setWarningToast(err instanceof Error ? err.message : 'Gagal menyelesaikan ujian.');
        }
      } finally {
        setSubmitting(false);
      }
    },
    [answerCacheKey, clearExamLocalStorage, sessionId, submitting]
  );

  const handleFinishExamRef = useRef(handleFinishExam);
  handleFinishExamRef.current = handleFinishExam;

  // Requirement 3: Pure client-side countdown timer using startedAt + durationMinutes fetched 1x at start
  useEffect(() => {
    if (status === 'SELESAI') return;
    const syncRemaining = () => {
      const serverAlignedNow = Date.now() + clockOffsetMsRef.current;
      const secs = Math.max(0, Math.floor((new Date(endsAt).getTime() - serverAlignedNow) / 1000));
      setRemainingSeconds(secs);
      if (secs === 0 && statusRef.current === 'SEDANG_UJIAN') {
        void handleFinishExamRef.current(false);
      }
    };
    syncRemaining();
    const timer = window.setInterval(syncRemaining, 1000);
    return () => window.clearInterval(timer);
  }, [endsAt, status]);

  // Requirement 3 & 4: ZERO Realtime/WebSocket & ZERO 1-5s intervals on student page.
  // Only 1 lean poll every 60 seconds checking exam/session status (`status` field).
  useEffect(() => {
    if (status === 'SELESAI') return;

    const checkExamStatus = async () => {
      if (unmountedRef.current || statusRef.current === 'SELESAI') return;
      try {
        const res = await apiFetch<StudentExamStatusResponse>(
          `/api/student/exams/${exam.id}/status?sessionId=${encodeURIComponent(sessionId)}`
        );
        if (unmountedRef.current) return;

        if (res.status === 'reset') {
          clearExamLocalStorage();
          onForceLogout();
          return;
        }

        if (res.status === 'selesai') {
          setEndedByTeacher(true);
          await handleFinishExamRef.current(true);
          return;
        }

        if (res.status === 'terblokir') {
          setStatus('TERBLOKIR');
          setBlockReason(res.lastViolationReason || 'Diblokir oleh Proktor.');
          return;
        }

        if (res.status === 'aktif') {
          if (statusRef.current === 'TERBLOKIR') {
            setStatus('SEDANG_UJIAN');
            setViolationCount(0);
            setBlockReason('');
            setWarningToast('Akses ujian Anda telah dibuka kembali oleh Proktor. Lanjutkan dengan tertib.');
          }
          if (res.endsAt && res.endsAt !== endsAtRef.current) {
            setEndsAt(res.endsAt);
          }
        }
      } catch {
        // Silent fallback during transient network blip; retried in next 60s cycle
      }
    };

    const statusPollTimer = window.setInterval(() => {
      void checkExamStatus();
    }, 60_000);

    return () => {
      window.clearInterval(statusPollTimer);
    };
  }, [clearExamLocalStorage, exam.id, onForceLogout, sessionId, status]);

  // Report Anti-Cheat Violation
  const reportViolation = useCallback(
    async (type: ViolationType, description: string) => {
      if (!exam.antiCheatEnabled || status !== 'SEDANG_UJIAN') return;
      const now = Date.now();
      if (now - lastViolationStamp.current < 2000) return;
      lastViolationStamp.current = now;

      try {
        const res = await apiFetch<{
          status: ExamSessionStatus;
          violationCount: number;
          maxViolations: number;
          triggeredBlock: boolean;
          lastViolationReason?: string;
        }>(`/api/student/sessions/${sessionId}/violation`, {
          method: 'POST',
          body: JSON.stringify({ type, description }),
        });
        setViolationCount(res.violationCount);
        if (res.triggeredBlock || res.status === 'TERBLOKIR') {
          setStatus('TERBLOKIR');
          setBlockReason(res.lastViolationReason || description);
        } else {
          setWarningToast(
            `Peringatan Anti-Kecurangan (${res.violationCount}/${res.maxViolations}): ${description}`
          );
        }
      } catch {
        // ignore network hiccup on violation report
      }
    },
    [exam.antiCheatEnabled, sessionId, status]
  );

  // Anti-Cheat DOM Event Listeners
  useEffect(() => {
    if (!exam.antiCheatEnabled || status !== 'SEDANG_UJIAN') return;

    const handleVisibility = () => {
      if (document.hidden) {
        reportViolation('TAB_SWITCH', 'Berpindah tab atau meminimalkan jendela browser');
      }
    };

    const handleBlur = () => {
      reportViolation('WINDOW_BLUR', 'Fokus keluar dari jendela aplikasi ujian');
    };

    const handleFullscreenChange = () => {
      const active = Boolean(document.fullscreenElement);
      setIsFullscreen(active);
      if (!active) {
        reportViolation('EXIT_FULLSCREEN', 'Keluar dari mode layar penuh (Fullscreen) ujian');
      }
    };

    const handleContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      reportViolation('CONTEXT_MENU', 'Mencoba membuka menu klik kanan');
    };

    const handleCopyCutPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      reportViolation('COPY_PASTE', 'Mencoba menyalin atau menempel teks (Copy/Cut/Paste)');
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if (
        e.key === 'F12' ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && (key === 'i' || key === 'j' || key === 'c')) ||
        ((e.ctrlKey || e.metaKey) && (key === 'c' || key === 'v' || key === 'u'))
      ) {
        e.preventDefault();
        reportViolation('DEVTOOLS_SHORTCUT', `Menekan pintasan terlarang (${e.key})`);
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('blur', handleBlur);
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('contextmenu', handleContextMenu);
    document.addEventListener('copy', handleCopyCutPaste);
    document.addEventListener('cut', handleCopyCutPaste);
    document.addEventListener('paste', handleCopyCutPaste);
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('blur', handleBlur);
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('contextmenu', handleContextMenu);
      document.removeEventListener('copy', handleCopyCutPaste);
      document.removeEventListener('cut', handleCopyCutPaste);
      document.removeEventListener('paste', handleCopyCutPaste);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [exam.antiCheatEnabled, reportViolation, status]);

  // Requirement 2: Save every click/change ONLY to localStorage `jawaban_[ujian_id]` (0 Supabase/API calls per click)
  const saveAnswerLocalOnly = (questionId: string, answer: string, isDoubtful: boolean) => {
    const updatedAt = new Date().toISOString();
    const nextRecord = {
      questionId,
      answer,
      isDoubtful,
      updatedAt,
    };
    unsyncedIdsRef.current.add(questionId);
    setAnswers((prev) => {
      const next = { ...prev, [questionId]: nextRecord };
      answersRef.current = next;
      persistAnswersLocally(next, currentIdxRef.current);
      return next;
    });
    setSavingIndicator('local');
  };

  const handleSelectOption = (originalKey: string) => {
    if (!currentQuestion || status !== 'SEDANG_UJIAN') return;
    saveAnswerLocalOnly(currentQuestion.id, originalKey, currentDoubtful);
  };

  const handleToggleDoubtful = () => {
    if (!currentQuestion || status !== 'SEDANG_UJIAN') return;
    saveAnswerLocalOnly(currentQuestion.id, currentAnswer, !currentDoubtful);
  };

  const handleEssayChange = (text: string) => {
    if (!currentQuestion || status !== 'SEDANG_UJIAN') return;
    saveAnswerLocalOnly(currentQuestion.id, text, currentDoubtful);
  };

  const formatTimer = (secs: number) => {
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
  };

  const requestFullscreen = () => {
    document.documentElement.requestFullscreen?.().catch(() => undefined);
  };

  if (status === 'SELESAI' && finishSummary) {
    return (
      <div className="min-h-screen cbt-soft-canvas flex items-center justify-center p-4">
        <div className="max-w-lg w-full cbt-soft-card rounded-2xl p-8 text-center">
          <div className="w-14 h-14 rounded-full bg-emerald-50 text-emerald-700 mx-auto flex items-center justify-center">
            <CheckCircle2 className="w-8 h-8" />
          </div>
          <h1 className="mt-4 text-2xl font-bold text-slate-900">
            {endedByTeacher ? 'Ujian diakhiri oleh guru' : 'Ujian Telah Diselesaikan'}
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            {exam.title} · {user.name} ({user.identifier})
          </p>

          {endedByTeacher && (
            <div className="mt-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs font-semibold text-amber-900">
              Ujian diakhiri oleh guru. Layar ujian telah dikunci dan seluruh jawaban Anda otomatis dikumpulkan ke server.
            </div>
          )}

          {finishSummary.showScoreAfterFinish && finishSummary.result ? (
            <div className="mt-6 bg-slate-50 border border-slate-200 rounded-lg p-5">
              <p className="text-xs font-medium text-slate-500">Nilai Akhir Sementara</p>
              <p className="mt-1 text-4xl font-bold font-mono tabular-nums text-teal-700">
                {finishSummary.result.finalScore.toFixed(1)}
              </p>
              <div className="mt-4 pt-4 border-t border-slate-200 grid grid-cols-3 gap-2 text-xs">
                <div>
                  <p className="text-slate-500">Benar PG</p>
                  <p className="font-mono font-semibold text-slate-900 mt-0.5 tabular-nums">
                    {finishSummary.result.pgCorrect} / {finishSummary.result.pgTotal}
                  </p>
                </div>
                <div>
                  <p className="text-slate-500">KKM</p>
                  <p className="font-mono font-semibold text-slate-900 mt-0.5 tabular-nums">
                    {finishSummary.result.kkm}
                  </p>
                </div>
                <div>
                  <p className="text-slate-500">Status</p>
                  <p
                    className={`font-semibold mt-0.5 ${
                      finishSummary.result.finalScore >= finishSummary.result.kkm
                        ? 'text-emerald-700'
                        : 'text-amber-700'
                    }`}
                  >
                    {finishSummary.result.finalScore >= finishSummary.result.kkm ? 'Tuntas' : 'Remedial'}
                  </p>
                </div>
              </div>
              {finishSummary.result.hasEssay && (
                <p className="mt-3 text-xs text-slate-500">
                  Nilai final menunggu koreksi soal Esai oleh guru mata pelajaran.
                </p>
              )}
            </div>
          ) : (
            <div className="mt-6 bg-slate-50 border border-slate-200 rounded-lg p-5 text-sm text-slate-600">
              Jawaban Anda telah tersimpan aman di server. Nilai akan diumumkan oleh guru/proktor.
            </div>
          )}

          <button
            type="button"
            onClick={onExitToDashboard}
            className="mt-6 w-full py-2.5 px-4 rounded-lg bg-teal-700 hover:bg-teal-800 text-white font-semibold text-sm transition-colors"
          >
            Kembali ke Daftar Ujian
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen cbt-soft-canvas flex flex-col select-none">
      {/* CandyCBT Top Bar */}
      <header className="cbt-exam-topbar text-white px-4 sm:px-6 py-3 border-b border-teal-950/60 sticky top-0 z-30">
        <div className="max-w-7xl mx-auto flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            {schoolLogo && (
              <img
                src={schoolLogo}
                alt={`Logo ${schoolName}`}
                className="w-9 h-9 rounded-lg object-contain bg-white p-0.5 shrink-0"
              />
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-xs text-teal-100/85 truncate">
                <span className="truncate">
                  {schoolName} · {user.className} ({user.room})
                </span>
                <span aria-hidden="true" className="hidden md:inline opacity-50">
                  ·
                </span>
                <LiveClockDate variant="micro" className="hidden md:inline-flex" />
              </div>
              <h1 className="text-sm sm:text-base font-bold truncate">
                {exam.subject} — {user.name}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {exam.antiCheatEnabled && (
              <div className="hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded bg-teal-900/70 text-xs font-mono tabular-nums">
                <ShieldAlert className="w-3.5 h-3.5 text-amber-300" />
                <span>
                  Pelanggaran: {violationCount}/{exam.maxViolations}
                </span>
              </div>
            )}

            <div
              className={`flex items-center gap-2 px-3 py-1.5 rounded-lg font-mono text-sm sm:text-base font-bold tabular-nums ${
                remainingSeconds <= 300 ? 'bg-red-600 text-white' : 'bg-white text-slate-900'
              }`}
            >
              <Clock className="w-4 h-4" />
              <span>{formatTimer(remainingSeconds)}</span>
            </div>

            {!isFullscreen && (
              <button
                type="button"
                onClick={requestFullscreen}
                title="Aktifkan Layar Penuh"
                className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-600 text-xs font-semibold whitespace-nowrap shrink-0"
              >
                <Maximize2 className="w-3.5 h-3.5" />
                Layar Penuh
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowMobileGrid((v) => !v)}
              className="lg:hidden inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-700 text-xs font-semibold whitespace-nowrap shrink-0"
            >
              <LayoutGrid className="w-4 h-4" />
              Soal
            </button>
          </div>
        </div>
      </header>

      {/* Warning Toast */}
      {warningToast && (
        <div className="bg-red-50 border-b border-red-200 px-6 py-2.5">
          <div className="max-w-7xl mx-auto flex items-center justify-between gap-4 text-sm text-red-800 font-medium">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <span>{warningToast}</span>
            </div>
            <button
              type="button"
              onClick={() => setWarningToast('')}
              className="text-xs font-semibold text-red-700 hover:underline whitespace-nowrap shrink-0"
            >
              Mengerti
            </button>
          </div>
        </div>
      )}

      {/* Main Two-Column Exam Stage */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Question Stage */}
        <section className="lg:col-span-8 bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-6 py-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="px-3 py-1 rounded-md bg-teal-700 text-white font-mono text-sm font-bold tabular-nums">
                SOAL NO. {currentQuestion?.displayNumber ?? currentIdx + 1}
              </span>
              <span className="text-xs font-medium text-slate-500">
                {currentQuestion?.type === 'ESAI' ? 'Soal Esai / Uraian' : 'Pilihan Ganda'}
              </span>
            </div>

            <div className="flex items-center gap-3">
              <span className="text-xs text-slate-500">
                {savingIndicator === 'saving'
                  ? 'Mengirim batch...'
                  : savingIndicator === 'saved'
                    ? 'Tersimpan di Server'
                    : savingIndicator === 'local'
                      ? 'Tersimpan di Perangkat'
                      : 'Cache Lokal Siap'}
              </span>
              <div className="flex items-center border border-slate-300 rounded-md overflow-hidden bg-white">
                {(['sm', 'md', 'lg'] as const).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => setFontSize(sz)}
                    className={`px-2.5 py-1 text-xs font-semibold ${
                      fontSize === sz ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {sz === 'sm' ? 'A-' : sz === 'md' ? 'A' : 'A+'}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {currentQuestion ? (
            <div className="p-6 sm:p-8 space-y-6">
              <div
                className={`text-slate-900 leading-relaxed whitespace-pre-line ${
                  fontSize === 'sm' ? 'text-sm' : fontSize === 'lg' ? 'text-lg' : 'text-base'
                }`}
              >
                {currentQuestion.text}
              </div>

              {currentQuestion.type === 'PG' ? (
                <div className="space-y-3">
                  {currentQuestion.options.map((opt) => {
                    const selected = currentAnswer === opt.originalKey;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => handleSelectOption(opt.originalKey)}
                        className={`w-full text-left p-4 rounded-lg border transition-colors flex items-start gap-3.5 ${
                          selected
                            ? 'border-teal-700 bg-teal-50/70'
                            : 'border-slate-200 bg-white hover:bg-slate-50'
                        }`}
                      >
                        <span
                          className={`w-8 h-8 rounded-full flex items-center justify-center font-mono text-sm font-bold shrink-0 border ${
                            selected
                              ? 'bg-teal-700 text-white border-teal-700'
                              : 'bg-slate-100 text-slate-700 border-slate-300'
                          }`}
                        >
                          {opt.key}
                        </span>
                        <span
                          className={`pt-1 text-slate-800 ${
                            fontSize === 'sm' ? 'text-sm' : fontSize === 'lg' ? 'text-lg' : 'text-base'
                          }`}
                        >
                          {opt.text}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div>
                  <label htmlFor="essay-box" className="block text-sm font-medium text-slate-700 mb-2">
                    Ketik Jawaban Uraian Anda:
                  </label>
                  <textarea
                    id="essay-box"
                    rows={7}
                    value={currentAnswer}
                    onChange={(e) => handleEssayChange(e.target.value)}
                    placeholder="Tuliskan jawaban lengkap dan jelas di sini..."
                    className="w-full p-4 rounded-lg border border-slate-300 bg-white text-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600 focus:border-teal-600 select-text"
                  />
                </div>
              )}
            </div>
          ) : batchError ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-sm text-red-700 font-medium">{batchError}</p>
              <button
                type="button"
                onClick={() => void ensureBatchForIndex(currentIdx)}
                className="px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold"
              >
                Muat Ulang Soal
              </button>
            </div>
          ) : (
            <div className="p-8 space-y-4">
              <div className="h-5 bg-slate-100 rounded animate-pulse w-3/4" />
              <div className="h-5 bg-slate-100 rounded animate-pulse w-1/2" />
              <div className="space-y-2.5 pt-2">
                {[1, 2, 3, 4].map((n) => (
                  <div key={n} className="h-12 bg-slate-50 border border-slate-100 rounded-lg animate-pulse" />
                ))}
              </div>
              {loadingBatch && (
                <p className="text-xs text-slate-400">Memuat 10 butir soal untuk paket ini...</p>
              )}
            </div>
          )}

          {/* Bottom Navigation Bar */}
          <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              disabled={currentIdx === 0}
              onClick={() => navigateToQuestion(currentIdx - 1)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-40 text-sm font-semibold text-slate-700 whitespace-nowrap"
            >
              <ChevronLeft className="w-4 h-4" />
              Soal Sebelumnya
            </button>

            <button
              type="button"
              onClick={handleToggleDoubtful}
              disabled={!currentQuestion}
              className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border text-sm font-semibold whitespace-nowrap transition-colors disabled:opacity-40 ${
                currentDoubtful
                  ? 'bg-amber-500 border-amber-600 text-white'
                  : 'bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100'
              }`}
            >
              <Flag className="w-4 h-4" />
              {currentDoubtful ? 'Ragu-Ragu (Aktif)' : 'Ragu-Ragu'}
            </button>

            {currentIdx < Math.max(0, totalQuestions - 1) ? (
              <button
                type="button"
                onClick={() => navigateToQuestion(currentIdx + 1)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-sm font-semibold whitespace-nowrap"
              >
                Soal Berikutnya
                <ChevronRight className="w-4 h-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmFinishOpen(true)}
                className="inline-flex items-center gap-1.5 px-5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-semibold whitespace-nowrap"
              >
                <CheckCircle2 className="w-4 h-4" />
                Selesai Ujian
              </button>
            )}
          </div>
        </section>

        {/* Right: Navigasi Nomor Soal (CandyCBT Palette) */}
        <aside
          className={`lg:col-span-4 bg-white border border-slate-200 rounded-xl p-5 space-y-5 ${
            showMobileGrid ? 'block' : 'hidden lg:block'
          }`}
        >
          <div className="flex items-center justify-between border-b border-slate-200 pb-3">
            <h2 className="text-sm font-bold text-slate-900">Daftar Nomor Soal</h2>
            <span className="text-xs font-mono tabular-nums text-slate-500">
              {answeredCount}/{totalQuestions} Terjawab
            </span>
          </div>

          <div className="grid grid-cols-5 gap-2.5">
            {Array.from({ length: totalQuestions }, (_, idx) => {
              const q = questionsByIdx[idx];
              const rec = q ? answers[q.id] : undefined;
              const isAnswered = typeof rec?.answer === 'string' && rec.answer.trim().length > 0;
              const isDoubt = Boolean(rec?.isDoubtful);
              const isCurrent = idx === currentIdx;

              let btnStyle = 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50';
              if (isDoubt) {
                btnStyle = 'bg-amber-400 border-amber-500 text-slate-900';
              } else if (isAnswered) {
                btnStyle = 'bg-teal-700 border-teal-800 text-white';
              }

              return (
                <button
                  key={q?.id || `slot-${idx}`}
                  type="button"
                  onClick={() => {
                    navigateToQuestion(idx);
                    setShowMobileGrid(false);
                  }}
                  className={`h-10 rounded-lg border font-mono text-sm font-bold tabular-nums transition-transform ${btnStyle} ${
                    isCurrent ? 'ring-2 ring-slate-900 ring-offset-1' : ''
                  }`}
                >
                  {q?.displayNumber ?? idx + 1}
                </button>
              );
            })}
          </div>

          <div className="pt-3 border-t border-slate-200 grid grid-cols-2 gap-2 text-xs text-slate-600">
            <div className="flex items-center gap-2">
              <span className="w-4 h-4 rounded bg-teal-700 inline-block shrink-0" />
              <span>Sudah Dijawab ({answeredCount})</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-4 h-4 rounded bg-amber-400 inline-block shrink-0" />
              <span>Ragu-Ragu ({doubtfulCount})</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-4 h-4 rounded border border-slate-300 bg-white inline-block shrink-0" />
              <span>Belum Dijawab ({Math.max(0, totalQuestions - answeredCount)})</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-4 h-4 rounded border-2 border-slate-900 inline-block shrink-0" />
              <span>Soal Aktif</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setConfirmFinishOpen(true)}
            className="w-full py-2.5 px-4 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold transition-colors"
          >
            Kumpulkan & Selesai Ujian
          </button>
        </aside>
      </main>

      {/* Anti-Cheat Block Overlay */}
      {status === 'TERBLOKIR' && (
        <div className="fixed inset-0 z-50 bg-slate-950/90 flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-white rounded-xl p-8 text-center border border-red-200">
            <div className="w-14 h-14 rounded-full bg-red-100 text-red-700 mx-auto flex items-center justify-center">
              <Lock className="w-7 h-7" />
            </div>
            <h2 className="mt-4 text-xl font-bold text-slate-900">Akses Ujian Terblokir Otomatis</h2>
            <p className="mt-2 text-sm text-slate-600">
              Sistem pemantauan kecurangan mendeteksi pelanggaran berulang ({violationCount}/{exam.maxViolations}):
            </p>
            <p className="mt-2 p-3 rounded-lg bg-red-50 border border-red-200 text-sm font-semibold text-red-800">
              {blockReason || 'Keluar dari area ujian yang diizinkan'}
            </p>
            <p className="mt-4 text-xs text-slate-500">
              Jawaban Anda sebelumnya tetap tersimpan aman. Silakan melapor kepada Proktor/Pengawas ruang untuk membuka kembali akses ujian Anda.
            </p>
            <button
              type="button"
              onClick={onExitToDashboard}
              className="mt-6 w-full py-2.5 px-4 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 text-sm font-semibold"
            >
              Kembali ke Halaman Daftar Ujian
            </button>
          </div>
        </div>
      )}

      {/* Confirm Finish Modal */}
      {confirmFinishOpen && (
        <div className="fixed inset-0 z-40 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-white rounded-xl p-6 border border-slate-200 space-y-4">
            <h3 className="text-lg font-bold text-slate-900">Konfirmasi Selesai Ujian</h3>
            <p className="text-sm text-slate-600">
              Anda telah menjawab <strong className="font-mono">{answeredCount}</strong> dari{' '}
              <strong className="font-mono">{totalQuestions}</strong> soal.
              {doubtfulCount > 0 && (
                <span className="block mt-1 text-amber-700 font-medium">
                  Masih terdapat {doubtfulCount} soal yang ditandai Ragu-Ragu.
                </span>
              )}
            </p>
            <p className="text-xs text-slate-500">
              Setelah dikumpulkan, Anda tidak dapat mengubah jawaban kembali.
            </p>
            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setConfirmFinishOpen(false)}
                className="px-4 py-2 rounded-lg border border-slate-300 text-sm font-semibold text-slate-700 hover:bg-slate-50"
              >
                Periksa Kembali
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleFinishExam(false)}
                className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-semibold"
              >
                {submitting ? 'Mengirim...' : 'Ya, Selesai & Kumpulkan'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
