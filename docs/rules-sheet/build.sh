#!/bin/bash
# Regenerate uht-general-rules.pdf from the HTML master.
# The HTML references LOGO_DATA_URI; this script inlines uht-logo.png.
set -e
cd "$(dirname "$0")"
URI="data:image/png;base64,$(base64 -i uht-logo.png)"
python3 - "$URI" <<'PY'
import sys
html = open('uht-general-rules.html').read().replace('LOGO_DATA_URI', sys.argv[1])
open('/tmp/uht-rules-build.html','w').write(html)
PY
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless=new --disable-gpu --no-pdf-header-footer \
  --print-to-pdf="uht-general-rules.pdf" \
  "file:///tmp/uht-rules-build.html" 2>/dev/null
rm -f /tmp/uht-rules-build.html
echo "built uht-general-rules.pdf ($(stat -f%z uht-general-rules.pdf) bytes)"
