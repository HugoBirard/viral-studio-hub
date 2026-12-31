import { Config } from "@remotion/cli/config";

Config.setVideoImageFormat("jpeg");
Config.setOverwriteOutput(true);
// ANGLE enables hardware-accelerated WebGL (Three.js 3D scenes) on Windows RTX GPU
Config.setChromiumOpenGlRenderer("angle");
