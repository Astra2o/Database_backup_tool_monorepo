// Package logger wraps zap into a tiny, opinionated logger with daily
// log-file rotation. One Logger instance is created at startup and
// passed by reference everywhere — services do not call into a
// package-level singleton.
package logger

import (
	"fmt"
	"os"
	"path/filepath"
	"time"

	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"gopkg.in/natefinch/lumberjack.v2"
)

// Logger is the interface services depend on. Keeping a narrow surface
// makes it easy to swap implementations (or no-op in tests).
type Logger interface {
	Debug(msg string, fields ...zap.Field)
	Info(msg string, fields ...zap.Field)
	Warn(msg string, fields ...zap.Field)
	Error(msg string, fields ...zap.Field)
	With(fields ...zap.Field) Logger
	Sync() error
}

type zapLogger struct{ inner *zap.Logger }

func (z *zapLogger) Debug(msg string, fields ...zap.Field) { z.inner.Debug(msg, fields...) }
func (z *zapLogger) Info(msg string, fields ...zap.Field)  { z.inner.Info(msg, fields...) }
func (z *zapLogger) Warn(msg string, fields ...zap.Field)  { z.inner.Warn(msg, fields...) }
func (z *zapLogger) Error(msg string, fields ...zap.Field) { z.inner.Error(msg, fields...) }
func (z *zapLogger) With(fields ...zap.Field) Logger       { return &zapLogger{inner: z.inner.With(fields...)} }
func (z *zapLogger) Sync() error                           { return z.inner.Sync() }

// New constructs a Logger that writes both to stdout (dev visibility)
// and to a daily-rotated file under logsDir.
func New(logsDir string, debug bool) (Logger, error) {
	if err := os.MkdirAll(logsDir, 0o755); err != nil {
		return nil, fmt.Errorf("logger: mkdir logs: %w", err)
	}

	level := zap.InfoLevel
	if debug {
		level = zap.DebugLevel
	}

	encCfg := zap.NewProductionEncoderConfig()
	encCfg.EncodeTime = zapcore.ISO8601TimeEncoder
	encCfg.EncodeLevel = zapcore.CapitalLevelEncoder

	fileEncoder := zapcore.NewJSONEncoder(encCfg)
	consoleEncoder := zapcore.NewConsoleEncoder(encCfg)

	logFile := filepath.Join(logsDir, fmt.Sprintf("collector-%s.log", time.Now().Format("2006-01-02")))
	fileWriter := zapcore.AddSync(&lumberjack.Logger{
		Filename:   logFile,
		MaxSize:    20, // MB
		MaxBackups: 14, // ~2 weeks
		MaxAge:     30, // days
		Compress:   true,
	})

	core := zapcore.NewTee(
		zapcore.NewCore(fileEncoder, fileWriter, level),
		zapcore.NewCore(consoleEncoder, zapcore.AddSync(os.Stdout), level),
	)

	return &zapLogger{inner: zap.New(core, zap.AddCaller(), zap.AddStacktrace(zap.ErrorLevel))}, nil
}

// Nop returns a no-op logger; useful in tests.
func Nop() Logger { return &zapLogger{inner: zap.NewNop()} }
