"use client";

import React, { useState, useRef, useEffect } from "react";
import Link from "next/link";
import {
  Mic,
  Square,
  Upload,
  Sparkles,
  AlertCircle,
  CheckCircle2,
  ShieldCheck,
  ArrowRight,
  Zap,
  RefreshCw,
  Radio,
  FileAudio,
  Headphones,
} from "lucide-react";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { WelcomeLanding } from "@/components/home/WelcomeLanding";
import { useAuth } from "@/context/AuthContext";
import { apiFetch, createIdempotencyKey } from "@/lib/api";
import {
  MAX_UPLOAD_MB,
  MAX_UPLOAD_BYTES,
  ALLOWED_AUDIO_EXTS,
  formatLocalDateTime,
} from "@/lib/constants";

function VoiceIntakeStudioContent() {
  const [isRecording, setIsRecording] = useState(false);
  const [recordingDuration, setRecordingDuration] = useState(0);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const [pipelineStage, setPipelineStage] = useState<
    "idle" | "transcribing" | "transcribed" | "extracting" | "complete" | "error"
  >("idle");
  const [statusMessage, setStatusMessage] = useState("");
  const [currentTranscript, setCurrentTranscript] = useState<{
    text: string;
    transcriptId?: string;
    duration?: number | null;
    language?: string | null;
    model?: string | null;
    provider?: string | null;
    wordTimestamps?: Array<{ word: string; start: number; end: number }> | null;
  } | null>(null);
  const [editedTranscript, setEditedTranscript] = useState("");
  const [lastFailedStage, setLastFailedStage] = useState<"transcribe" | "extract" | "pipeline" | null>(null);
  const [generatedTicket, setGeneratedTicket] = useState<any | null>(null);
  const [selectedWordIndex, setSelectedWordIndex] = useState<number | null>(null);
  const [submissionKey, setSubmissionKey] = useState<string>(() => createIdempotencyKey("voice"));

  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<any>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);

  // Manage object URL lifecycle (prevents memory leak)
  useEffect(() => {
    if (!audioBlob) {
      setAudioUrl(null);
      return;
    }
    const url = URL.createObjectURL(audioBlob);
    setAudioUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [audioBlob]);

  // Cleanup recorder resources on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
      if (audioContextRef.current && audioContextRef.current.state !== "closed") {
        audioContextRef.current.close().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    if (isRecording) {
      timerRef.current = setInterval(() => setRecordingDuration((prev) => prev + 1), 1000);
    } else if (timerRef.current) {
      clearInterval(timerRef.current);
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [isRecording]);

  const drawWaveform = () => {
    if (!canvasRef.current || !analyserRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const analyser = analyserRef.current;
    const bufferLength = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);

    const render = () => {
      analyser.getByteFrequencyData(dataArray);
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      const barWidth = (canvas.width / bufferLength) * 2.5;
      let x = 0;

      for (let i = 0; i < bufferLength; i += 1) {
        const barHeight = (dataArray[i] / 255) * canvas.height * 0.85;
        const gradient = ctx.createLinearGradient(0, canvas.height - barHeight, 0, canvas.height);
        gradient.addColorStop(0, "#38bdf8");
        gradient.addColorStop(0.5, "#6366f1");
        gradient.addColorStop(1, "#10b981");
        ctx.fillStyle = gradient;
        ctx.fillRect(x, canvas.height - barHeight, barWidth - 1, barHeight);
        x += barWidth + 1;
      }

      animationFrameRef.current = requestAnimationFrame(render);
    };
    render();
  };

  const resetForNewAudio = () => {
    setGeneratedTicket(null);
    setCurrentTranscript(null);
    setEditedTranscript("");
    setSelectedWordIndex(null);
    setPipelineStage("idle");
    setStatusMessage("");
    setLastFailedStage(null);
    setSubmissionKey(createIdempotencyKey("voice"));
  };

  const validateClientAudio = (candidate: File): string | null => {
    if (!candidate) return "No audio file selected.";
    if (candidate.size === 0) return "The selected audio file is empty (0 bytes).";
    if (candidate.size > MAX_UPLOAD_BYTES) {
      return `Audio file exceeds the ${MAX_UPLOAD_MB}MB upload limit.`;
    }
    const lower = candidate.name.toLowerCase();
    const hasAllowedExt = ALLOWED_AUDIO_EXTS.some((ext) => lower.endsWith(ext));
    if (!hasAllowedExt) {
      return `Unsupported file format. Allowed: ${ALLOWED_AUDIO_EXTS.join(", ")}`;
    }
    return null;
  };

  const acceptSelectedFile = (selected: File) => {
    resetForNewAudio();
    const validationErr = validateClientAudio(selected);
    if (validationErr) {
      setFile(null);
      setAudioBlob(null);
      setPipelineStage("error");
      setStatusMessage(validationErr);
      return;
    }
    setFile(selected);
    setAudioBlob(selected);
    setRecordingDuration(0);
  };

  const startRecording = async () => {
    try {
      resetForNewAudio();
      setAudioBlob(null);
      setFile(null);
      setRecordingDuration(0);

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      const audioCtx = new AudioCtx();
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      const source = audioCtx.createMediaStreamSource(stream);
      source.connect(analyser);

      audioContextRef.current = audioCtx;
      analyserRef.current = analyser;

      const preferredMime = MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : MediaRecorder.isTypeSupported("audio/ogg")
        ? "audio/ogg"
        : "";
      const mediaRecorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);

      mediaRecorderRef.current = mediaRecorder;
      audioChunksRef.current = [];

      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunksRef.current.push(e.data);
      };

      mediaRecorder.onstop = () => {
        const mimeType = (mediaRecorder.mimeType || "audio/webm").split(";")[0];
        const ext = mimeType.includes("wav") ? ".wav" : mimeType.includes("ogg") ? ".ogg" : ".webm";
        const blob = new Blob(audioChunksRef.current, { type: mimeType });
        const recordedFile = new File([blob], `recorded_voice_${Date.now()}${ext}`, { type: mimeType });
        setAudioBlob(blob);
        setFile(recordedFile);
        stream.getTracks().forEach((track) => track.stop());
        if (audioContextRef.current && audioContextRef.current.state !== "closed") {
          audioContextRef.current.close().catch(() => {});
        }
        if (animationFrameRef.current) {
          cancelAnimationFrame(animationFrameRef.current);
        }
      };

      mediaRecorder.start();
      setIsRecording(true);
      drawWaveform();
    } catch {
      setStatusMessage("Microphone access denied or unavailable on this device.");
      setPipelineStage("error");
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && isRecording) {
      mediaRecorderRef.current.stop();
      setIsRecording(false);
    }
  };

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") setDragActive(true);
    else if (e.type === "dragleave") setDragActive(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      acceptSelectedFile(e.dataTransfer.files[0]);
    }
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      acceptSelectedFile(e.target.files[0]);
    }
  };

  const seekAudio = (seconds: number, idx: number) => {
    setSelectedWordIndex(idx);
    if (audioPlayerRef.current) {
      audioPlayerRef.current.currentTime = Math.max(0, seconds);
      audioPlayerRef.current.play().catch(() => {});
    }
  };

  const isBusy = pipelineStage === "transcribing" || pipelineStage === "extracting";

  // Stage 1: Transcribe via Whisper Large V3
  const handleGenerateTranscript = async () => {
    if (isBusy) return;
    const audioPayload = file || audioBlob;
    if (!audioPayload) {
      setPipelineStage("error");
      setStatusMessage("Please record or upload an audio file first.");
      return;
    }

    setPipelineStage("transcribing");
    setStatusMessage("Uploading & transcribing with Groq Whisper Large V3...");
    setGeneratedTicket(null);
    setLastFailedStage(null);

    const formData = new FormData();
    formData.append("audio", audioPayload, (audioPayload as File).name || "voice_intake.wav");

    try {
      const data = await apiFetch<any>("/api/transcribe", {
        method: "POST",
        body: formData,
        timeoutMs: 90000,
      });

      const text = data.transcript || data.text;
      if (!text) throw new Error("Transcription returned empty text.");

      setCurrentTranscript({
        text,
        transcriptId: data.transcriptId,
        duration: data.duration,
        language: data.language,
        model: data.model,
        provider: data.provider,
        wordTimestamps: Array.isArray(data.wordTimestamps) ? data.wordTimestamps : [],
      });
      setEditedTranscript(text);
      setPipelineStage("transcribed");
      setStatusMessage(
        `Transcribed via ${data.model || "Whisper"}. Review & edit if needed, then generate ticket.`
      );
    } catch (err: any) {
      setPipelineStage("error");
      setLastFailedStage("transcribe");
      setStatusMessage(err?.message || "Audio transcription failed.");
    }
  };

  // Stage 2: Extract structured ITIL ticket
  const handleGenerateTicket = async () => {
    if (isBusy) return;
    const transcriptText = (editedTranscript || currentTranscript?.text || "").trim();
    if (!transcriptText) {
      setPipelineStage("error");
      setStatusMessage("Transcript text is required to extract a ticket.");
      return;
    }

    setPipelineStage("extracting");
    setStatusMessage("Redacting PII & extracting ITIL ticket via openai/gpt-oss-20b...");
    setLastFailedStage(null);

    try {
      const data = await apiFetch<any>("/api/tickets/extract", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": submissionKey,
        },
        body: JSON.stringify({
          transcript: transcriptText,
          transcriptId: currentTranscript?.transcriptId || null,
        }),
      });

      setGeneratedTicket(data);
      setPipelineStage("complete");
      setStatusMessage(
        data.duplicate
          ? `Duplicate submission prevented — showing ticket #${data.ticketNumber}.`
          : `Ticket #${data.ticketNumber} created (${data.extractionSource || "ai"}).`
      );
    } catch (err: any) {
      setPipelineStage("error");
      setLastFailedStage("extract");
      setStatusMessage(err?.message || "Ticket extraction failed.");
    }
  };

  // Combined E2E flow
  const processAudioIngestion = async () => {
    if (isBusy) return;
    const audioPayload = file || audioBlob;
    if (!audioPayload) {
      setPipelineStage("error");
      setStatusMessage("Please record or upload an audio file first.");
      return;
    }

    setPipelineStage("transcribing");
    setStatusMessage("Running full voice-to-ticket pipeline (Whisper Large V3 + openai/gpt-oss-20b)...");
    setGeneratedTicket(null);
    setCurrentTranscript(null);
    setLastFailedStage(null);

    const formData = new FormData();
    formData.append("audio", audioPayload, (audioPayload as File).name || "voice_intake.wav");

    try {
      const data = await apiFetch<any>("/api/transcript", {
        method: "POST",
        headers: { "Idempotency-Key": submissionKey },
        body: formData,
        timeoutMs: 120000,
      });

      setCurrentTranscript({
        text: data.transcript,
        transcriptId: data.transcriptId,
        duration: data.duration ?? null,
        language: data.language ?? null,
        model: data.ticket?.extraction_model ?? null,
        provider: data.extractionSource ?? null,
        wordTimestamps: Array.isArray(data.wordTimestamps) ? data.wordTimestamps : [],
      });
      setEditedTranscript(data.transcript || "");
      setGeneratedTicket(data);
      setPipelineStage("complete");
      setStatusMessage(
        data.duplicate
          ? `Duplicate submission prevented — showing ticket #${data.ticketNumber}.`
          : `Ticket #${data.ticketNumber} created and persisted to the database.`
      );
    } catch (err: any) {
      setPipelineStage("error");
      setLastFailedStage("pipeline");
      setStatusMessage(err?.message || "Pipeline processing failed.");
    }
  };

  const handleRetry = () => {
    if (lastFailedStage === "extract" && (editedTranscript || currentTranscript?.text)) {
      handleGenerateTicket();
    } else if (lastFailedStage === "transcribe") {
      handleGenerateTranscript();
    } else {
      processAudioIngestion();
    }
  };

  const formatTimer = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  };

  return (
    <div className="space-y-8 max-w-5xl mx-auto">
      <div className="text-center space-y-3">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-indigo-950 text-indigo-300 border border-indigo-800 text-xs font-semibold">
          <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
          <span>Whisper Large V3 + openai/gpt-oss-20b</span>
        </div>
        <h1 className="text-4xl md:text-5xl font-extrabold tracking-tight text-slate-900">
          Employee Voice Intake Studio
        </h1>
        <p className="text-slate-600 text-sm md:text-base max-w-2xl mx-auto leading-relaxed">
          Record or upload an audio support memo. Transcript text and word timestamps are PII-masked before AI extraction and database storage. Raw audio access remains restricted and is not anonymized.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-12 gap-6 items-stretch">
        {/* Live Mic Studio */}
        <div className="md:col-span-6 bg-slate-900 border border-slate-800 rounded-2xl p-6 flex flex-col justify-between shadow-2xl">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <Radio className={`w-4 h-4 ${isRecording ? "text-red-400 animate-pulse" : "text-slate-400"}`} />
              <span className="text-xs font-bold uppercase tracking-wider text-slate-300">
                Live Voice Console
              </span>
            </div>
            {isRecording && (
              <span className="px-2.5 py-0.5 rounded-full text-xs font-mono font-bold bg-red-950 text-red-400 border border-red-800">
                REC {formatTimer(recordingDuration)}
              </span>
            )}
          </div>

          <div className="h-28 bg-slate-950 border border-slate-800 rounded-xl flex items-center justify-center relative overflow-hidden mb-6">
            <canvas ref={canvasRef} width={400} height={112} className="w-full h-full" />
            {!isRecording && !audioBlob && (
              <div className="absolute inset-0 flex flex-col items-center justify-center text-slate-400 text-xs gap-1.5">
                <Mic className="w-6 h-6 text-slate-500" />
                <span>Microphone inactive • Ready to record</span>
              </div>
            )}
            {!isRecording && audioBlob && (
              <div className="absolute inset-0 flex items-center justify-center text-emerald-400 text-xs font-semibold gap-2 bg-emerald-950/20">
                <CheckCircle2 className="w-5 h-5" />
                <span>
                  Audio captured
                  {recordingDuration > 0 ? ` (${formatTimer(recordingDuration)})` : ""} • Ready
                </span>
              </div>
            )}
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={isRecording ? stopRecording : startRecording}
            className={`w-full py-4 rounded-xl font-bold text-sm transition-all flex items-center justify-center gap-3 shadow-lg disabled:opacity-50 ${
              isRecording
                ? "bg-red-600 hover:bg-red-700 text-white"
                : "bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white"
            }`}
          >
            {isRecording ? (
              <>
                <Square className="w-5 h-5 fill-current" />
                <span>Stop Recording</span>
              </>
            ) : (
              <>
                <Mic className="w-5 h-5" />
                <span>Start Microphone Intake</span>
              </>
            )}
          </button>
        </div>

        {/* File Upload */}
        <div className="md:col-span-6 bg-slate-900 border border-slate-800 rounded-2xl p-6 flex flex-col justify-between shadow-2xl">
          <div>
            <div className="flex items-center justify-between mb-4">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-300">
                Upload Support Audio
              </span>
              <span className="text-[11px] text-slate-400">
                Max {MAX_UPLOAD_MB}MB
              </span>
            </div>

            <div
              onDragEnter={handleDrag}
              onDragLeave={handleDrag}
              onDragOver={handleDrag}
              onDrop={handleDrop}
              className={`border-2 border-dashed rounded-xl p-6 text-center transition-all cursor-pointer ${
                dragActive
                  ? "border-indigo-500 bg-indigo-950/30"
                  : "border-slate-700 hover:border-slate-500 bg-slate-950/60"
              }`}
            >
              <input
                type="file"
                accept={ALLOWED_AUDIO_EXTS.join(",")}
                onChange={handleFileInput}
                className="hidden"
                id="audio-file-input"
              />
              <label htmlFor="audio-file-input" className="cursor-pointer flex flex-col items-center gap-2">
                <Upload className="w-6 h-6 text-indigo-400" />
                <span className="text-xs font-semibold text-slate-200">
                  {file ? file.name : "Click to browse or drag audio here"}
                </span>
                <span className="text-[11px] text-slate-400">
                  WAV, MP3, M4A, WEBM, OGG, FLAC, AAC • Up to {MAX_UPLOAD_MB}MB
                </span>
              </label>
            </div>

            {audioUrl && (
              <div className="mt-4 p-3 rounded-xl bg-slate-950 border border-slate-800 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs text-slate-300 truncate">
                  <Headphones className="w-4 h-4 text-indigo-400 shrink-0" />
                  <span className="truncate font-medium">{file?.name || "Recording"}</span>
                  <span className="text-[10px] text-slate-400 font-mono">
                    ({((audioBlob?.size || file?.size || 0) / 1024).toFixed(1)} KB)
                  </span>
                </div>
                <audio ref={audioPlayerRef} controls src={audioUrl} className="h-8 max-w-[240px]" />
              </div>
            )}
          </div>

          <div className="mt-6 grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              disabled={!audioBlob || isBusy}
              onClick={handleGenerateTranscript}
              className="py-3.5 px-4 rounded-xl font-bold text-sm flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-white"
            >
              {pipelineStage === "transcribing" ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Transcribing...</span>
                </>
              ) : (
                <>
                  <FileAudio className="w-4 h-4" />
                  <span>1. Transcribe</span>
                </>
              )}
            </button>

            <button
              type="button"
              disabled={!audioBlob || isBusy}
              onClick={processAudioIngestion}
              className="py-3.5 px-4 rounded-xl font-bold text-sm flex items-center justify-center gap-2 bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white"
            >
              {isBusy ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Processing...</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" />
                  <span>Full E2E Pipeline</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Status Banner */}
      {pipelineStage !== "idle" && (
        <div
          role={pipelineStage === "error" ? "alert" : "status"}
          className={`p-4 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${
            pipelineStage === "error"
              ? "bg-red-950 border-red-800 text-red-100"
              : pipelineStage === "complete" || pipelineStage === "transcribed"
              ? "bg-emerald-950 border-emerald-800 text-emerald-100"
              : "bg-indigo-950 border-indigo-800 text-indigo-100"
          }`}
        >
          <div className="flex items-center gap-3 text-xs md:text-sm font-medium">
            {pipelineStage === "error" && <AlertCircle className="w-5 h-5 text-red-400 shrink-0" />}
            {(pipelineStage === "complete" || pipelineStage === "transcribed") && (
              <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
            )}
            {isBusy && <RefreshCw className="w-5 h-5 text-indigo-400 animate-spin shrink-0" />}
            <span>{statusMessage}</span>
          </div>

          {pipelineStage === "error" && (audioBlob || editedTranscript) && (
            <button
              type="button"
              onClick={handleRetry}
              className="px-3 py-1.5 rounded-lg bg-red-800 hover:bg-red-700 text-white text-xs font-bold flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Retry</span>
            </button>
          )}
        </div>
      )}

      {/* Stage 1 Transcript Preview & Edit */}
      {currentTranscript && (
        <div className="bg-slate-900 border border-slate-700 rounded-2xl p-6 shadow-2xl space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">PII-Redacted Transcript</h3>
              {currentTranscript.language && (
                <span className="text-[10px] font-mono uppercase bg-slate-800 text-slate-300 px-2 py-0.5 rounded">
                  {currentTranscript.language}
                </span>
              )}
              {typeof currentTranscript.duration === "number" && (
                <span className="text-[10px] font-mono bg-slate-800 text-slate-300 px-2 py-0.5 rounded">
                  {currentTranscript.duration.toFixed(1)}s
                </span>
              )}
              {currentTranscript.model && (
                <span className="text-[10px] font-mono bg-indigo-950 text-indigo-300 px-2 py-0.5 rounded">
                  {currentTranscript.model}
                </span>
              )}
            </div>

            {pipelineStage !== "complete" && (
              <button
                type="button"
                disabled={isBusy}
                onClick={handleGenerateTicket}
                className="px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white"
              >
                {pipelineStage === "extracting" ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Extracting Ticket...</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>2. Generate AI Ticket</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </>
                )}
              </button>
            )}
          </div>

          {currentTranscript.wordTimestamps && currentTranscript.wordTimestamps.length > 0 && (
            <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl leading-7">
              {currentTranscript.wordTimestamps.map((w, idx, arr) => {
                const isRedacted = typeof w.word === "string" && w.word.includes("[REDACTED");
                return (
                  <React.Fragment key={idx}>
                    <span
                      onClick={() => seekAudio(w.start, idx)}
                      title={isRedacted ? "Redacted" : `${w.start}s - ${w.end}s`}
                      className={`inline-block px-1.5 py-0.5 mb-1 rounded text-xs cursor-pointer transition-colors ${
                        selectedWordIndex === idx
                          ? "bg-indigo-600 text-white font-bold"
                          : isRedacted
                          ? "bg-red-950 text-red-300 border border-red-800 font-mono"
                          : "hover:bg-slate-800 text-slate-300"
                      }`}
                    >
                      {w.word}
                    </span>
                    {idx < arr.length - 1 ? " " : null}
                  </React.Fragment>
                );
              })}
            </div>
          )}

          {pipelineStage !== "complete" && (
            <div>
              <label className="block text-[11px] font-semibold text-slate-400 mb-1">
                Review or edit transcript before ticket generation:
              </label>
              <textarea
                rows={4}
                value={editedTranscript}
                onChange={(e) => setEditedTranscript(e.target.value)}
                className="w-full p-3 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              />
            </div>
          )}
        </div>
      )}

      {/* Stage 2 Ticket Result */}
      {generatedTicket && (
        <div className="bg-slate-900 border border-slate-700 rounded-2xl p-6 md:p-8 shadow-2xl space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-5">
            <div>
              <div className="flex flex-wrap items-center gap-2 mb-1">
                <span className="text-xs font-mono font-bold text-indigo-300 bg-indigo-950 border border-indigo-800 px-2 py-0.5 rounded">
                  {generatedTicket.ticketNumber}
                </span>
                <span className="text-xs px-2.5 py-0.5 rounded-full font-bold bg-amber-950 text-amber-300 border border-amber-800">
                  {generatedTicket.ticket?.priority || generatedTicket.analysis?.priority}
                </span>
                <span className="text-xs px-2.5 py-0.5 rounded-full font-semibold bg-slate-800 text-slate-200">
                  {generatedTicket.ticket?.category || generatedTicket.analysis?.category}
                </span>
                {generatedTicket.isHeuristic && (
                  <span className="text-[10px] px-2 py-0.5 rounded bg-amber-900 text-amber-200 font-bold">
                    Heuristic Fallback
                  </span>
                )}
              </div>
              <h2 className="text-xl md:text-2xl font-extrabold text-white">
                {generatedTicket.ticket?.title || generatedTicket.analysis?.title}
              </h2>
              {generatedTicket.slaDueAt && (
                <p className="text-xs text-slate-400 mt-1">
                  Resolution SLA due: {formatLocalDateTime(generatedTicket.slaDueAt)}
                </p>
              )}
            </div>

            <Link
              href="/employee"
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2"
            >
              <span>View in My Tickets</span>
              <ArrowRight className="w-4 h-4" />
            </Link>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Routed Team
              </span>
              <p className="text-sm font-bold text-indigo-300">
                {generatedTicket.ticket?.assigned_team || generatedTicket.analysis?.assigned_team}
              </p>
              <p className="text-[11px] text-slate-500">
                Source: {generatedTicket.extractionSource || "unknown"}
                {generatedTicket.extractionModel ? ` (${generatedTicket.extractionModel})` : ""}
              </p>
            </div>

            <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Sentiment
              </span>
              {(() => {
                const sentiment =
                  generatedTicket.ticket?.sentiment || generatedTicket.analysis?.sentiment || "Neutral";
                const emotion =
                  generatedTicket.ticket?.customer_emotion || generatedTicket.analysis?.customer_emotion || "";
                const showEmotion =
                  Boolean(emotion.trim()) && emotion.trim().toLowerCase() !== sentiment.trim().toLowerCase();
                return (
                  <>
                    <p className="text-sm font-bold text-amber-400">{sentiment}</p>
                    {showEmotion && (
                      <p className="text-[11px] text-slate-400">{emotion}</p>
                    )}
                  </>
                );
              })()}
            </div>

            <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Runbook Candidate
              </span>
              {generatedTicket.ticket?.can_auto_resolve ? (
                <div className="flex items-center gap-1.5 text-emerald-400 font-bold text-sm">
                  <Zap className="w-4 h-4" />
                  <span>{generatedTicket.ticket?.runbook_action}</span>
                </div>
              ) : (
                <p className="text-sm font-medium text-slate-300">Manual Dispatch Required</p>
              )}
            </div>
          </div>

          {generatedTicket.warning && (
            <div className="p-3 rounded-xl bg-amber-950 border border-amber-800 text-amber-200 text-xs">
              {generatedTicket.warning}
            </div>
          )}

          <div className="p-5 rounded-xl bg-slate-950 border border-slate-800 space-y-1">
            <span className="text-[10px] font-bold uppercase tracking-widest text-indigo-400">
              Suggested Resolution
            </span>
            <p className="text-xs text-slate-300 whitespace-pre-line font-medium">
              {generatedTicket.ticket?.suggested_resolution ||
                generatedTicket.analysis?.suggested_resolution}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

export default function VoiceIntakeStudio() {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 text-brand-muted bg-brand-bg">
        <RefreshCw className="w-6 h-6 animate-spin text-brand-blue" />
        <span className="text-xs font-medium">Loading Smart Desk Ai...</span>
      </div>
    );
  }

  if (!user) {
    return <WelcomeLanding />;
  }

  return (
    <ProtectedRoute>
      <VoiceIntakeStudioContent />
    </ProtectedRoute>
  );
}
