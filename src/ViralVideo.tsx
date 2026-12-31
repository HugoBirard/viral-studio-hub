import React from "react";
import { AbsoluteFill, Audio, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { THEMES } from "./themes";
import { MascotMood, PixelMascot } from "./components/PixelMascot";
import { KineticCaptions, WordTiming } from "./components/KineticCaptions";
import { MotionVisual, VisualSpec } from "./components/MotionVisuals";
import { isScene3DType, Scene3DStudio, splitHeadlineAccent } from "./components/Scene3DStudio";
import { beatPulse, maskedRise } from "./motionCurves";

export interface EpisodeScene {
  id: string;
  start: number;
  end: number;
  mood: MascotMood;
  headline?: string;
  visual: VisualSpec;
}

export interface EpisodeData {
  episodeId: string;
  brand: string;
  themeId: string;
  audioFile: string;
  durationSec: number;
  bpm?: number;
  beats?: number[];
  captionPosition?: "top" | "bottom";
  showMascot?: boolean;
  ctaPrefix?: string;
  ctaKeyword?: string;
  scenes: EpisodeScene[];
  words: WordTiming[];
}

export const ViralVideo: React.FC<{ data: EpisodeData }> = ({ data }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const t = frame / fps;

  const theme = THEMES[data.themeId] ?? THEMES.claudeCream;

  // Locate active scene
  let sceneIdx = 0;
  for (let i = 0; i < data.scenes.length; i++) {
    if (t >= data.scenes[i].start) sceneIdx = i;
  }
  const scene = data.scenes[sceneIdx];
  const sceneStartFrame = Math.round(scene.start * fps);
  const sceneDurFrames = Math.max(1, Math.round((scene.end - scene.start) * fps));
  const localFrame = Math.max(0, frame - sceneStartFrame);

  // Determine if voice is actively speaking on this frame for pixel mascot lip-sync
  const isSpeaking = data.words.some((w) => t >= w.start - 0.03 && t <= w.end + 0.03);

  const headlineSpring = spring({
    frame: localFrame,
    fps,
    config: { damping: 15, stiffness: 170 },
  });

  const overallProgress = Math.min(1, frame / Math.max(1, durationInFrames - 1));
  const pulse = beatPulse(t, data.beats);
  const headRise = maskedRise(localFrame, 0, 28);

  // Optional viral keyword CTA overlay in the final ~2.1 seconds (inspired by @bytebene 3D falling blocks)
  const ctaKeyword = (data.ctaKeyword || "").trim().toUpperCase();
  const ctaPrefix = (data.ctaPrefix || "Commente").trim();
  const ctaDurationFrames = Math.min(Math.round(fps * 2.15), Math.max(1, Math.round(durationInFrames * 0.35)));
  const ctaStartFrame = Math.max(0, durationInFrames - ctaDurationFrames);
  const ctaLocalFrame = frame - ctaStartFrame;
  const showCta = ctaKeyword.length > 0 && ctaLocalFrame >= 0;
  const ctaFade = showCta ? interpolate(ctaLocalFrame, [0, 12], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }) : 0;
  const ctaChars = ctaKeyword.slice(0, 14).split("");

  // Detect real WebGL 3D scene -> switch to full-bleed cinematic 3D layout (completely different from Claude 2D!)
  const is3DScene = isScene3DType(scene.visual.type);
  const splitHead = scene.headline ? splitHeadlineAccent(scene.headline) : null;

  return (
    <AbsoluteFill
      style={{
        backgroundColor: theme.bg,
        backgroundImage: is3DScene ? "none" : `radial-gradient(${theme.dotColor} 2px, transparent 2px)`,
        backgroundSize: "32px 32px",
        fontFamily: "'Segoe UI', 'Inter', system-ui, sans-serif",
        overflow: "hidden",
      }}
    >
      {/* Master audio track */}
      {data.audioFile && <Audio src={staticFile(data.audioFile)} />}

      {is3DScene ? (
        <>
          {/* FULL-BLEED 1080x1920 REAL THREE.JS WEBGL 3D SCENE */}
          <Scene3DStudio
            type={scene.visual.type as any}
            theme={theme}
            localFrame={localFrame}
            durationFrames={sceneDurFrames}
            pulse={pulse}
            sceneProps={scene.visual.props}
          />

          {/* Top & Bottom subtle cinematic vignette so white typography pops cleanly over 3D */}
          <div
            style={{
              position: "absolute",
              inset: 0,
              background:
                theme.id === "cityDay"
                  ? "linear-gradient(180deg, rgba(10,20,38,0.52) 0%, rgba(10,20,38,0.04) 26%, rgba(10,20,38,0.04) 70%, rgba(10,20,38,0.62) 100%)"
                  : "linear-gradient(180deg, rgba(3,5,12,0.78) 0%, rgba(3,5,12,0.05) 28%, rgba(3,5,12,0.08) 70%, rgba(3,5,12,0.82) 100%)",
              pointerEvents: "none",
              zIndex: 10,
            }}
          />

          {/* Ultra-minimal 4px progress hairline at very top */}
          <div style={{ position: "absolute", top: 0, left: 0, right: 0, height: 6, background: "rgba(255,255,255,0.12)", zIndex: 35 }}>
            <div style={{ width: `${overallProgress * 100}%`, height: "100%", background: theme.accent }} />
          </div>

          {/* @bytebene-style crisp top 3D headline (pure white + glowing accent keyword, zero box clutter) */}
          {splitHead && (
            <div
              style={{
                position: "absolute",
                top: 128,
                left: 56,
                right: 56,
                textAlign: "center",
                zIndex: 25,
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  fontSize: 64,
                  fontWeight: 900,
                  lineHeight: 1.08,
                  letterSpacing: "-0.035em",
                  color: "#FFFFFF",
                  textShadow: "0 10px 32px rgba(0,0,0,0.65)",
                  opacity: headRise.opacity,
                  transform: `translateY(${headRise.translateY}px)`,
                }}
              >
                {splitHead.lead ? `${splitHead.lead} ` : ""}
                <span style={{ color: theme.accent }}>{splitHead.keyword}</span>
              </div>
            </div>
          )}

          {/* Bold 3D pill captions (bottom by default in 3D mode so the hero 3D object owns center frame!) */}
          <KineticCaptions
            words={data.words}
            theme={theme}
            position={data.captionPosition === "top" ? "bottom" : "bottom"}
            variant="cinema3d"
          />

          {/* Minimalist discrete brand footer (no Claude boxes, no mascot) */}
          <div
            style={{
              position: "absolute",
              bottom: 92,
              left: 0,
              right: 0,
              display: "flex",
              justifyContent: "center",
              zIndex: 25,
            }}
          >
            <div
              style={{
                fontSize: 22,
                fontWeight: 800,
                letterSpacing: "0.18em",
                color: "rgba(255,255,255,0.68)",
                textTransform: "uppercase",
                textShadow: "0 4px 16px rgba(0,0,0,0.7)",
              }}
            >
              {data.brand}
            </div>
          </div>
        </>
      ) : (
        <>
          {/* Subtle warm ambient glow behind center stage */}
          <div
            style={{
              position: "absolute",
              top: 460,
              left: "50%",
              width: 920,
              height: 920,
              marginLeft: -460,
              borderRadius: "50%",
              background: `radial-gradient(circle, ${theme.accentSoft} 0%, transparent 70%)`,
              transform: `scale(${1 + Math.sin(frame * 0.03) * 0.05 + pulse * 0.06})`,
            }}
          />

          {/* Top thin progress bar */}
          <div style={{ position: "absolute", top: 76, left: 64, right: 64, height: 6, background: theme.cardBorder, borderRadius: 99 }}>
            <div style={{ width: `${overallProgress * 100}%`, height: "100%", background: theme.accent, borderRadius: 99 }} />
          </div>

          {/* Top HUD: Brand pill + Step counter */}
          <div
            style={{
              position: "absolute",
              top: 108,
              left: 64,
              right: 64,
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              zIndex: 25,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                background: theme.cardBg,
                border: `2px solid ${theme.cardBorder}`,
                padding: "10px 22px",
                borderRadius: 99,
                boxShadow: `0 6px 18px ${theme.shadow}`,
              }}
            >
              <span style={{ width: 12, height: 12, borderRadius: "50%", background: theme.accent }} />
              <span style={{ fontSize: 24, fontWeight: 800, color: theme.text, letterSpacing: "0.04em" }}>
                {data.brand.toUpperCase()}
              </span>
            </div>

            <div
              style={{
                background: theme.cardBg,
                border: `2px solid ${theme.cardBorder}`,
                padding: "10px 22px",
                borderRadius: 99,
                fontSize: 24,
                fontWeight: 800,
                color: theme.textMuted,
                boxShadow: `0 6px 18px ${theme.shadow}`,
              }}
            >
              <span style={{ color: theme.accent }}>{String(sceneIdx + 1).padStart(2, "0")}</span> /{" "}
              {String(data.scenes.length).padStart(2, "0")}
            </div>
          </div>

          {/* Kinetic Word-by-Word Captions (top safe area, never overlapping visual card!) */}
          <KineticCaptions words={data.words} theme={theme} position={data.captionPosition ?? "top"} />

          {/* Center Stage: Sleek 60fps Motion Graphics Visual */}
          <div
            style={{
              position: "absolute",
              top: 470,
              left: 0,
              right: 0,
              height: 820,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 15,
            }}
          >
            {scene.headline && (
              <div style={{ overflow: "hidden", marginBottom: 26 }}>
                <div
                  style={{
                    fontSize: 38,
                    fontWeight: 800,
                    color: theme.textMuted,
                    letterSpacing: "-0.035em",
                    opacity: headRise.opacity,
                    transform: `translateY(${headRise.translateY}px)`,
                  }}
                >
                  {scene.headline}
                </div>
              </div>
            )}
            <div style={{ transform: `scale(${1 + pulse * 0.015})` }}>
              <MotionVisual
                spec={scene.visual}
                theme={theme}
                localFrame={localFrame}
                durationFrames={sceneDurFrames}
              />
            </div>
          </div>

          {/* Bottom-Right Signature Animated Pixel Mascot (toggleable per style!) */}
          {data.showMascot !== false && (
            <div
              style={{
                position: "absolute",
                bottom: 165,
                right: 68,
                zIndex: 40,
              }}
            >
              <PixelMascot
                theme={theme}
                mood={scene.mood}
                isSpeaking={isSpeaking}
                size={285}
                sceneStartFrame={sceneStartFrame}
              />
            </div>
          )}

          {/* Bottom-Left Subtle Episode Tag */}
          <div
            style={{
              position: "absolute",
              bottom: 215,
              left: 68,
              display: "flex",
              alignItems: "center",
              gap: 12,
              background: theme.cardBg,
              border: `2px solid ${theme.cardBorder}`,
              padding: "14px 24px",
              borderRadius: 20,
              boxShadow: `0 10px 24px ${theme.shadow}`,
              zIndex: 25,
            }}
          >
            <span style={{ fontSize: 24, fontWeight: 800, color: theme.accent }}>
              {sceneIdx + 1} / {data.scenes.length}
            </span>
            <span style={{ fontSize: 22, fontWeight: 700, color: theme.textMuted }}>
              {scene.headline ?? data.brand}
            </span>
          </div>
        </>
      )}

      {/* Optional Viral Comment CTA Overlay (final ~2.1s, tactile 3D letter cubes) */}
      {showCta && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            background: "rgba(9, 10, 14, 0.72)",
            backdropFilter: "blur(8px)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 28,
            opacity: ctaFade,
            zIndex: 60,
          }}
        >
          <div
            style={{
              fontSize: 44,
              fontWeight: 900,
              color: "#ffffff",
              letterSpacing: "-0.02em",
              textShadow: "0 8px 28px rgba(0,0,0,0.65)",
            }}
          >
            {ctaPrefix}{" "}
            <span style={{ color: theme.accent }}>{ctaKeyword}</span>
          </div>
          <div
            style={{
              display: "flex",
              gap: ctaChars.length > 8 ? 10 : 16,
              flexWrap: "wrap",
              justifyContent: "center",
              maxWidth: 940,
            }}
          >
            {ctaChars.map((ch, idx) => {
              const drop = spring({
                frame: Math.max(0, ctaLocalFrame - idx * 3),
                fps,
                config: { damping: 12, stiffness: 210, mass: 0.75 },
              });
              const y = interpolate(drop, [0, 1], [-120, 0]);
              const rot = interpolate(drop, [0, 1], [idx % 2 === 0 ? -14 : 14, 0]);
              const boxSize = ctaChars.length > 8 ? 78 : 106;
              return (
                <div
                  key={`${ch}-${idx}`}
                  style={{
                    width: ch === " " ? 34 : boxSize,
                    height: boxSize,
                    borderRadius: 20,
                    background: ch === " " ? "transparent" : "linear-gradient(180deg, #ffffff 0%, #e4e7ef 100%)",
                    border: ch === " " ? "none" : `3px solid ${theme.accent}`,
                    color: "#0e1017",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: ctaChars.length > 8 ? 44 : 58,
                    fontWeight: 900,
                    boxShadow: ch === " " ? "none" : `0 18px 36px rgba(0,0,0,0.55), 0 0 24px ${theme.accentSoft}`,
                    transform: `translateY(${y}px) rotate(${rot}deg) scale(${0.75 + drop * 0.25})`,
                    opacity: drop,
                  }}
                >
                  {ch}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </AbsoluteFill>
  );
};
