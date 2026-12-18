// Copies the face engine and its four models from node_modules into www/ (run after npm install).
const fs = require('fs'), path = require('path');
const src = path.join(__dirname, 'node_modules', '@vladmandic', 'face-api');
const www = path.join(__dirname, 'www');
fs.mkdirSync(path.join(www, 'models'), { recursive: true });
fs.copyFileSync(path.join(src, 'dist', 'face-api.js'), path.join(www, 'face-api.js'));
fs.copyFileSync(path.join(src, 'LICENSE'), path.join(www, 'face-api-LICENSE.txt'));
for (const m of ['tiny_face_detector_model', 'ssd_mobilenetv1_model', 'face_landmark_68_model', 'face_recognition_model'])
  for (const ext of ['-weights_manifest.json', '.bin'])
    fs.copyFileSync(path.join(src, 'model', m + ext), path.join(www, 'models', m + ext));
console.log('face engine copied');
