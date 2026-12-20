'use strict';

// Strip provider tags only when separated from the title by a delimiter.
const prefix = /^[\s|¦│┃]*(?:4k|uhd|fhd|hd|sd|2160p|1080p|720p|en|eng|english|uk|us|fr|de|es|it|nl|ru|pt|ar|hi|tr|gr|el|nf|netflix|amz|amazon|hbo|max|cam|d\+|disney\+)(?:\s*[-|¦│┃:]+\s*)/iu;
function cleanTitle(value) {
  let title = String(value || '').trim(), previous;
  do {
    previous = title;
    title = title.replace(prefix, '').trim();
  } while (title && title !== previous);
  return title || String(value || '').trim();
}
function isCam(value) {
  // Providers place quality tags before or after the title, sometimes in brackets.
  return /(?<![\p{L}\p{N}])(?:cam(?:rip)?|hdcam)(?![\p{L}\p{N}])/iu.test(String(value || ''));
}
module.exports = { cleanTitle, isCam };
