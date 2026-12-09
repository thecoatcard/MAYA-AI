# Run with Windows PowerShell and the Microsoft Zira Desktop system voice.
Add-Type -AssemblyName System.Speech
$output = Join-Path $PSScriptRoot "../public/maya-startup-guide.wav"
$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    $voice.SelectVoice("Microsoft Zira Desktop")
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(
        16000,
        [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
        [System.Speech.AudioFormat.AudioChannel]::Mono
    )
    $voice.SetOutputToWaveFile($output, $format)
    $voice.Speak(@"
Hi, I'm Maya AI. Here's how to get started.
First, pick a working folder. This is where I search for files and save your work.
Next, connect Gemini. Add a Gemini key in Connections to use chat, voice mode, and reply audio.
Then, start a conversation. Type a request or turn on voice. Use the at sign to attach context and the slash key to find commands.
"@)
} finally {
    $voice.Dispose()
}
