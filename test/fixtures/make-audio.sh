#!/bin/bash
# Builds a synthetic Hinglish "meeting" (espeak-ng voices) with pauses, long silences and a >45 s monologue.
set -e
cd "$(dirname "$0")"; T=$(mktemp -d)
say() { espeak-ng -v "$1" -s "$2" -p "$3" -w "$T/$4.wav" "$5"; ffmpeg -loglevel error -y -i "$T/$4.wav" -ar 16000 -ac 1 "$T/$4.r.wav"; echo "file '$T/$4.r.wav'" >> "$T/list.txt"; }
sil() { ffmpeg -loglevel error -y -f lavfi -i anullsrc=r=16000:cl=mono -t "$1" "$T/sil$2.wav"; echo "file '$T/sil$2.wav'" >> "$T/list.txt"; }
sil 3 a
say hi 150 40 a1 "नमस्ते सब लोग। आज की meeting में हम quarterly report discuss करेंगे।"
sil 1 b
say en-us 160 70 b1 "Thanks Rahul. Before we start, can everyone confirm they received the deck?"
sil 6 c
say hi+f3 140 60 c1 "हाँ मुझे मिल गया। लेकिन slide number five में कुछ numbers गलत हैं।"
sil 0.8 d
say en-gb 150 30 d1 "Okay, let us fix that today itself. Priya, can you take that action item?"
sil 8 e
MONO="हम पिछले तीन महीनों के sales numbers देख रहे हैं। North region में growth अच्छी रही है, लेकिन South region में थोड़ी गिरावट आई है। Marketing team ने नया campaign launch किया था, उसका असर अगले quarter में दिखेगा। हमें budget को भी review करना होगा क्योंकि travel expenses बहुत बढ़ गए हैं। मैं सुझाव देता हूँ कि हम हर हफ्ते एक छोटी review meeting रखें ताकि सबको progress पता रहे। इसके अलावा hiring plan पर भी बात करनी है, दो नए engineers join करने वाले हैं।"
say hi 135 40 e1 "$MONO $MONO"
sil 2 f
say en-us 160 70 f1 "Great, that sounds like a plan. Let us meet again next Monday."
sil 4 g
ffmpeg -loglevel error -y -f concat -safe 0 -i "$T/list.txt" -ar 16000 -ac 1 -c:a pcm_s16le meeting.wav
rm -rf "$T"; ffprobe -v error -show_entries format=duration -of csv=p=0 meeting.wav
