import { useEffect, useRef, useState } from 'react'
import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  MonitorCheck,
  ShieldCheck,
  UserRound,
  Video,
  VideoOff,
} from 'lucide-react'
import AdminDashboard from './AdminDashboard'
import './App.css'

const EXAM_SECONDS = 15 * 60

function formatTime(seconds) {
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
}

function getHeadTurn(landmarks) {
  const leftEye = landmarks[33]
  const rightEye = landmarks[263]
  const nose = landmarks[1]
  const eyeSpan = Math.abs(leftEye.x - rightEye.x)

  if (!eyeSpan) return 0
  return (nose.x - (leftEye.x + rightEye.x) / 2) / eyeSpan
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    credentials: 'same-origin',
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || 'The request could not be completed.')
  return data
}

function App() {
  return window.location.pathname === '/admin' ? <AdminDashboard /> : <CandidateApp />
}

function CandidateApp() {
  const [questions, setQuestions] = useState([])
  const [screen, setScreen] = useState('entry')
  const [inviteCode, setInviteCode] = useState(() => new URLSearchParams(window.location.search).get('code') || '')
  const [candidateName, setCandidateName] = useState('')
  const [entryError, setEntryError] = useState('')
  const [isVerifyingInvite, setIsVerifyingInvite] = useState(false)
  const [isStartingExam, setIsStartingExam] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submissionError, setSubmissionError] = useState('')
  const [monitorSyncError, setMonitorSyncError] = useState('')
  const [currentIndex, setCurrentIndex] = useState(0)
  const [answers, setAnswers] = useState({})
  const [secondsLeft, setSecondsLeft] = useState(EXAM_SECONDS)
  const [cameraStatus, setCameraStatus] = useState('off')
  const [detectorStatus, setDetectorStatus] = useState('off')
  const [cameraError, setCameraError] = useState('')
  const [detectorError, setDetectorError] = useState('')
  const [faceStatus, setFaceStatus] = useState('Waiting for camera')
  const [faceCount, setFaceCount] = useState(0)
  const [warnings, setWarnings] = useState([])
  const [voiceAlertUnavailable, setVoiceAlertUnavailable] = useState(false)
  const [result, setResult] = useState(null)

  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const detectorRef = useRef(null)
  const animationRef = useRef(null)
  const examActiveRef = useRef(false)
  const warningCandidateRef = useRef({ message: '', since: 0 })
  const warnedStateRef = useRef('')
  const lastSpokenWarningAtRef = useRef({})
  const submitExamRef = useRef(null)
  const submitInProgressRef = useRef(false)

  useEffect(() => {
    if (screen !== 'exam') return

    const timer = window.setInterval(() => {
      setSecondsLeft((previous) => {
        if (previous <= 1) {
          window.clearInterval(timer)
          return 0
        }
        return previous - 1
      })
    }, 1000)

    return () => window.clearInterval(timer)
  }, [screen])

  useEffect(() => {
    if (screen === 'exam' && secondsLeft === 0) submitExamRef.current?.()
  }, [screen, secondsLeft])

  useEffect(() => {
    if (screen === 'exam' && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current
      videoRef.current.play().catch(() => {})
    }
  }, [screen])

  useEffect(
    () => () => {
      examActiveRef.current = false
      window.speechSynthesis?.cancel()
      stopCamera()
    },
    [],
  )

  async function verifyInvite(event) {
    event.preventDefault()
    setEntryError('')
    setIsVerifyingInvite(true)
    try {
      const data = await requestJson('/api/exam/validate', {
        method: 'POST',
        body: JSON.stringify({ code: inviteCode.trim() }),
      })
      setCandidateName(data.candidateName)
      window.history.replaceState(null, '', '/')
      setScreen('setup')
    } catch (error) {
      setEntryError(error.message)
    } finally {
      setIsVerifyingInvite(false)
    }
  }

  async function startCamera() {
    try {
      stopCamera()
      setCameraStatus('loading')
      setDetectorStatus('loading')
      setCameraError('')
      setDetectorError('')
      setFaceStatus('Starting face detection')
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: 640, height: 480 },
        audio: false,
      })
      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play()
      }
      setCameraStatus('ready')

      const vision = await FilesetResolver.forVisionTasks(
        'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/wasm',
      )
      detectorRef.current = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath:
            'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
          delegate: 'CPU',
        },
        numFaces: 2,
        runningMode: 'VIDEO',
      })

      setDetectorStatus('ready')
      detectFaces()
    } catch (error) {
      console.error(error)
      if (streamRef.current) {
        setCameraStatus('ready')
        setDetectorStatus('error')
        setFaceStatus('Face detection could not start')
        setDetectorError(error instanceof Error ? error.message : 'Unknown face detection error')
      } else {
        setCameraStatus('error')
        setDetectorStatus('off')
        if (error?.name === 'NotAllowedError') {
          setCameraError('Camera access was denied. Allow camera access in your browser settings, then try again.')
        } else if (error?.name === 'NotFoundError') {
          setCameraError('No camera was found. Connect a camera and try again.')
        } else {
          setCameraError(error instanceof Error ? error.message : 'Unable to access the camera.')
        }
      }
    }
  }

  function detectFaces() {
    if (!detectorRef.current || !videoRef.current) return

    const video = videoRef.current
    if (!video.videoWidth || !video.videoHeight) {
      animationRef.current = window.requestAnimationFrame(detectFaces)
      return
    }
    const now = performance.now()
    const result = detectorRef.current.detectForVideo(video, now)
    const faces = result.faceLandmarks || []
    setFaceCount(faces.length)

    if (faces.length === 0) {
      setFaceStatus('Face not detected')
      trackWarning('Face not detected')
    } else if (faces.length > 1) {
      setFaceStatus('Multiple faces detected')
      trackWarning('Multiple faces detected')
    } else {
      const headTurn = getHeadTurn(faces[0])

      if (Math.abs(headTurn) > 0.22) {
        setFaceStatus('Head turned away — please face the screen')
        trackWarning('Head turned away from screen')
      } else {
        setFaceStatus('Face detected and facing the screen')
        trackWarning('')
      }
    }

    animationRef.current = window.requestAnimationFrame(detectFaces)
  }

  function addWarning(message) {
    setWarnings((previous) => {
      const recent = previous[previous.length - 1]
      if (recent?.message === message && Date.now() - recent.time < 3000) return previous
      return [...previous, { id: crypto.randomUUID(), message, time: Date.now() }].slice(-20)
    })
  }

  function speakReminder(text) {
    if (!('speechSynthesis' in window)) {
      setVoiceAlertUnavailable(true)
      return
    }

    window.speechSynthesis.cancel()
    const reminder = new SpeechSynthesisUtterance(text)
    reminder.lang = 'en-US'
    reminder.rate = 0.95
    reminder.onerror = () => setVoiceAlertUnavailable(true)
    window.speechSynthesis.speak(reminder)
  }

  function trackWarning(message) {
    if (!message) {
      warningCandidateRef.current = { message: '', since: 0 }
      warnedStateRef.current = ''
      return
    }

    const now = Date.now()
    if (warningCandidateRef.current.message !== message) {
      warningCandidateRef.current = { message, since: now }
      return
    }

    if (now - warningCandidateRef.current.since >= 1200 && warnedStateRef.current !== message) {
      addWarning(message)
      warnedStateRef.current = message
      if (examActiveRef.current) {
        const eventTypes = {
          'Face not detected': 'face_missing',
          'Head turned away from screen': 'head_turn',
          'Multiple faces detected': 'multiple_faces',
        }
        recordMonitoringEvent(eventTypes[message])
      }
      const reminders = {
        'Head turned away from screen':
          'Please do not move your head. Maintain the required posture and concentrate on your exam.',
        'Face not detected':
          'Your face is not visible. Please return to the camera, maintain the required posture, and focus on your exam. If your face stays out of view, the session may be paused or ended according to the exam rules.',
      }
      const reminder = reminders[message]
      const lastSpokenAt = lastSpokenWarningAtRef.current[message] || 0

      if (reminder && examActiveRef.current && now - lastSpokenAt >= 8000) {
        speakReminder(reminder)
        lastSpokenWarningAtRef.current[message] = now
      }
    }
  }

  async function recordMonitoringEvent(type) {
    if (!type) return
    try {
      await requestJson('/api/exam/events', {
        method: 'POST',
        body: JSON.stringify({ type }),
      })
      setMonitorSyncError('')
    } catch (error) {
      setMonitorSyncError(`Monitoring alert could not reach the invigilator: ${error.message}`)
    }
  }

  function saveAnswer(questionId, optionIndex) {
    setAnswers((previous) => ({ ...previous, [questionId]: optionIndex }))
    requestJson('/api/exam/answer', {
      method: 'POST',
      body: JSON.stringify({ questionId, optionIndex }),
    }).catch((error) => {
      setMonitorSyncError(`Your answer could not be saved to the server: ${error.message}`)
    })
  }

  function stopCamera() {
    if (animationRef.current) window.cancelAnimationFrame(animationRef.current)
    detectorRef.current?.close()
    detectorRef.current = null
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
  }

  async function beginExam() {
    if (cameraStatus !== 'ready' || detectorStatus !== 'ready' || isStartingExam) return
    setIsStartingExam(true)
    setEntryError('')
    try {
      const data = await requestJson('/api/exam/start', {
        method: 'POST',
        body: JSON.stringify({ code: inviteCode.trim() }),
      })
      setQuestions(data.questions)
      setAnswers({})
      setCurrentIndex(0)
      setSecondsLeft(EXAM_SECONDS)
      setWarnings([])
      setVoiceAlertUnavailable(false)
      setMonitorSyncError('')
      setSubmissionError('')
      setIsSubmitting(false)
      submitInProgressRef.current = false
      warningCandidateRef.current = { message: '', since: 0 }
      warnedStateRef.current = ''
      examActiveRef.current = true
      setScreen('exam')
    } catch (error) {
      setEntryError(error.message)
    } finally {
      setIsStartingExam(false)
    }
  }

  async function submitExam() {
    if (submitInProgressRef.current) return
    submitInProgressRef.current = true
    setIsSubmitting(true)
    setSubmissionError('')
    try {
      const data = await requestJson('/api/exam/submit', {
        method: 'POST',
        body: JSON.stringify({ answers }),
      })
      setResult(data)
      examActiveRef.current = false
      window.speechSynthesis?.cancel()
      stopCamera()
      setScreen('result')
    } catch (error) {
      submitInProgressRef.current = false
      setIsSubmitting(false)
      setSubmissionError(`Could not submit the exam. Your answers remain saved; try again. ${error.message}`)
    }
  }

  useEffect(() => {
    submitExamRef.current = submitExam
  })

  const currentQuestion = questions[currentIndex]
  const answeredCount = Object.keys(answers).length

  if (screen === 'entry') {
    return (
      <main className="app-shell">
        <header className="topbar">
          <div className="brand"><MonitorCheck size={23} /> ExamMonitor</div>
          <a className="secure-label" href="/admin">Invigilator sign in</a>
        </header>
        <section className="entry-card">
          <p className="eyebrow">Candidate access</p>
          <h1>Enter your exam invitation</h1>
          <p className="lead">Use the single-use invitation code provided by your invigilator. Your answers, score, and timestamped camera observations are stored for invigilator review. Camera video is processed on this device and is not recorded or uploaded.</p>
          <form className="entry-form" onSubmit={verifyInvite}>
            <label htmlFor="exam-code">Invitation code</label>
            <input
              id="exam-code"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck="false"
              value={inviteCode}
              onChange={(event) => setInviteCode(event.target.value)}
              placeholder="Paste your exam code"
              required
            />
            {entryError && <p className="admin-error" role="alert">{entryError}</p>}
            <button className="primary-button" disabled={isVerifyingInvite}>
              {isVerifyingInvite ? 'Checking code...' : 'Continue'}
            </button>
          </form>
        </section>
      </main>
    )
  }

  if (screen === 'result') {
    const percentage = result?.percentage ?? 0
    return (
      <main className="app-shell result-shell">
        <header className="topbar">
          <div className="brand"><MonitorCheck size={23} /> ExamMonitor</div>
          <div className="secure-label"><ShieldCheck size={16} /> Session Complete</div>
        </header>
        <section className="result-card">
          <div className="result-icon"><CheckCircle2 size={42} /></div>
          <p className="eyebrow">Exam submitted</p>
          <h1>Your score</h1>
          <div className="score-ring" style={{ '--score': `${percentage * 3.6}deg` }}>
            <div><strong>{percentage}%</strong><span>{result?.score}/{result?.total}</span></div>
          </div>
          <p className="result-copy">
            You answered {result?.score || 0} out of {result?.total || 0} questions correctly.
          </p>
          <div className="result-stats">
            <div><span>Answered</span><strong>{answeredCount}/{questions.length}</strong></div>
            <div><span>Warnings</span><strong>{warnings.length}</strong></div>
            <div><span>Time left</span><strong>{formatTime(secondsLeft)}</strong></div>
          </div>
          <button className="primary-button" onClick={() => window.location.assign('/')}>
            Return to home
          </button>
        </section>
      </main>
    )
  }

  if (screen === 'setup') {
    return (
      <main className="app-shell">
        <header className="topbar">
          <div className="brand"><MonitorCheck size={23} /> ExamMonitor</div>
          <div className="secure-label"><ShieldCheck size={16} /> Secure test environment</div>
        </header>

        <section className="setup-layout">
          <div className="setup-copy">
            <p className="eyebrow">Practice assessment</p>
            <h1>Check your setup before starting</h1>
            <p className="candidate-badge">Invitation assigned to <strong>{candidateName}</strong></p>
            <p className="lead">Complete the camera check to continue. Your video is processed locally and is never uploaded.</p>

            <div className="check-list">
              <div><span className={cameraStatus === 'ready' ? 'check done' : 'check'}><Video size={16} /></span><div><strong>Camera access</strong><p>{cameraStatus === 'ready' ? 'Camera is working' : 'Allow access to continue'}</p></div></div>
              <div><span className={detectorStatus === 'ready' ? 'check done' : 'check'}><UserRound size={16} /></span><div><strong>Face detection</strong><p>{cameraStatus !== 'ready' ? 'Waiting for camera check' : faceStatus}</p></div></div>
              <div><span className="check"><MonitorCheck size={16} /></span><div><strong>Exam workspace</strong><p>Single session · 15 minutes</p></div></div>
            </div>
          </div>

          <div className="camera-card">
            <div className="camera-frame">
              {cameraStatus !== 'ready' && (
                <div className="camera-placeholder">
                  {cameraStatus === 'error' ? <VideoOff size={38} /> : <Video size={38} />}
                  <span>{cameraStatus === 'loading' ? 'Allow camera access in the browser prompt...' : 'Camera preview'}</span>
                </div>
              )}
              <video ref={videoRef} muted playsInline />
              {cameraStatus === 'ready' && detectorStatus === 'ready' && <div className="face-guide" />}
            </div>
            <div className="camera-footer">
              <button className="secondary-button" onClick={startCamera} disabled={cameraStatus === 'loading'}>
                {cameraStatus === 'ready' ? 'Restart camera' : 'Enable camera'}
              </button>
              <button className="primary-button" onClick={beginExam} disabled={cameraStatus !== 'ready' || detectorStatus !== 'ready' || isStartingExam}>
                {isStartingExam ? 'Starting exam...' : <>Start exam <ChevronRight size={17} /></>}
              </button>
            </div>
            {entryError && <p className="camera-error" role="alert"><AlertTriangle size={15} /> {entryError}</p>}
            {cameraStatus === 'error' && (
              <p className="camera-error"><AlertTriangle size={15} /> {cameraError}</p>
            )}
            {detectorStatus === 'error' && (
              <p className="camera-error"><AlertTriangle size={15} /> Face detection failed to load: {detectorError}. Check your internet connection and restart the camera.</p>
            )}
          </div>
        </section>
      </main>
    )
  }

  return (
    <main className="app-shell exam-shell">
      <header className="topbar exam-topbar">
        <div className="brand"><MonitorCheck size={23} /> ExamMonitor</div>
        <div className={secondsLeft < 60 ? 'timer danger' : 'timer'}><Clock3 size={18} /><span>{formatTime(secondsLeft)}</span></div>
      </header>

      <div className="exam-layout">
        <aside className="question-panel">
          <div className="panel-heading">
            <span>Question {currentIndex + 1} of {questions.length}</span>
            <strong>{answeredCount} answered</strong>
          </div>
          <div className="progress-track"><div style={{ width: `${((currentIndex + 1) / questions.length) * 100}%` }} /></div>

          {currentQuestion ? (
            <div className="question-content">
              <span className="category">{currentQuestion.category}</span>
              <h1>{currentQuestion.question}</h1>
              <div className="options">
                {currentQuestion.options.map((option, optionIndex) => (
                  <button
                    key={option}
                    className={Number(answers[currentQuestion.id]) === optionIndex ? 'option selected' : 'option'}
                    onClick={() => saveAnswer(currentQuestion.id, optionIndex)}
                  >
                    <span>{String.fromCharCode(65 + optionIndex)}</span>
                    {option}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="loading-question">Loading questions...</div>
          )}

          <div className="question-footer">
            <button
              className="nav-button"
              onClick={() => setCurrentIndex((index) => Math.max(0, index - 1))}
              disabled={currentIndex === 0}
            ><ChevronLeft size={17} /> Previous</button>
            {currentIndex === questions.length - 1 ? (
              <button className="submit-button" onClick={submitExam} disabled={isSubmitting}>
                {isSubmitting ? 'Submitting...' : 'Submit exam'}
              </button>
            ) : (
              <button className="nav-button next" onClick={() => setCurrentIndex((index) => Math.min(questions.length - 1, index + 1))}>
                Next <ChevronRight size={17} />
              </button>
            )}
          </div>
          {submissionError && <p className="camera-error" role="alert">{submissionError}</p>}
        </aside>

        <aside className="monitor-panel">
          <div className="monitor-heading"><span><Video size={16} /> Live monitoring</span><strong><i /> Active</strong></div>
          <div className="monitor-video">
            <video ref={videoRef} muted playsInline />
            <div className="monitor-overlay">
              <span className={faceStatus !== 'Face detected and facing the screen' ? 'status-warning' : 'status-ok'}>
                {faceStatus !== 'Face detected and facing the screen' ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
                {faceCount === 1 ? '1 face detected' : `${faceCount} faces detected`}
              </span>
            </div>
          </div>
          <div className="monitor-status">
            <strong>{faceStatus}</strong>
            <span>Position: Camera at eye level</span>
          </div>
          {voiceAlertUnavailable && (
            <p className="voice-alert-note">Voice alerts aren't available in this browser. Visual warnings will continue.</p>
          )}
          {monitorSyncError && <p className="voice-alert-note" role="alert">{monitorSyncError}</p>}
          <div className="warning-list">
            <div className="warning-heading">Session warnings <span>{warnings.length}</span></div>
            {warnings.length === 0 ? (
              <div className="no-warnings"><ShieldCheck size={18} /> No warnings detected</div>
            ) : (
              warnings.slice(-3).reverse().map((warning) => (
                <div className="warning-item" key={warning.id}><AlertTriangle size={15} /><span>{warning.message}</span></div>
              ))
            )}
          </div>
          <div className="privacy-note"><ShieldCheck size={15} /> Video stays on this device</div>
        </aside>
      </div>
    </main>
  )
}

export default App
