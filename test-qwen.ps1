
$ErrorActionPreference = "Stop"

$apiUrl = "http://localhost:1235/v1/chat/completions"
$model = "qwen/qwen3.8-27b"

$filename = "1_Життя_любить_тебе_Луїза_Хей_Розділ_1_Аудіокниги_українською"

$body = @{
    model = $model
    messages = @(
        @{
            role = "system"
            content = @"
Ти спеціаліст із визначення авторів та назв аудіокниг.

Поверни виключно JSON такого формату:
{
  "author": "ім'я автора",
  "title": "назва книги",
  "part": 1,
  "confidence": 0.95
}

Правила:
- Автор може бути на початку або в кінці назви.
- Ігноруй слова Аудіокнига, audiobook, українською.
- Розділ або частину перетворюй на число.
- Якщо частину не вказано, використовуй 1.
- Не вигадуй інформацію.
- Якщо автора або назву неможливо визначити, поверни null.
"@
        }
        @{
            role = "user"
            content = $filename
        }
    )
    temperature = 0
}

Write-Host "`n=== AUDIOBOOK ORGANIZER ===" -ForegroundColor Cyan
Write-Host "Модель: $model"
Write-Host "Файл: $filename"

try {
    Write-Host "`nНадсилаю запит до Qwen..." -ForegroundColor Yellow

    $json = $body | ConvertTo-Json -Depth 10

    $result = Invoke-RestMethod `
        -Uri $apiUrl `
        -Method Post `
        -ContentType "application/json; charset=utf-8" `
        -Body ([System.Text.Encoding]::UTF8.GetBytes($json))

    if ($result.error) {
        throw ($result.error | ConvertTo-Json -Depth 10)
    }

    if (-not $result.choices -or $result.choices.Count -eq 0) {
        throw "API не повернув choices."
    }

    Write-Host "`n=== ВІДПОВІДЬ QWEN ===" -ForegroundColor Green
    Write-Host $result.choices[0].message.content
}
catch {
    Write-Host "`n=== ПОМИЛКА ===" -ForegroundColor Red
    Write-Host $_.Exception.Message

    if ($_.ErrorDetails.Message) {
        Write-Host $_.ErrorDetails.Message
    }
}

Write-Host "`nНатисни Enter для завершення..."
Read-Host
