// Package registration owns the one-time activation-key → JWT exchange
// and the related credential persistence. After Register succeeds it
// hands the new token to the api.Client and the secrets store.
package registration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/dbbackuptool/collector/internal/api"
	"github.com/dbbackuptool/collector/internal/logger"
	"github.com/dbbackuptool/collector/internal/secrets"
	"github.com/dbbackuptool/collector/internal/storage"
)

// Request mirrors the UI's onboarding form.
type Request struct {
	MonitoolURL   string `json:"monitoolUrl"`
	ActivationKey string `json:"activationKey"`
	MachineName   string `json:"machineName"`
}

// Result is what the UI receives back; mostly used for display
// (collectorId on the dashboard).
type Result struct {
	CollectorID    string    `json:"collectorId"`
	TokenExpiresAt time.Time `json:"tokenExpiresAt"`
	PollInterval   int       `json:"pollIntervalSeconds"`
}

// Service is a thin orchestrator — it doesn't keep state of its own.
type Service struct {
	api      *api.Client
	secrets  secrets.Store
	settings *storage.SettingsRepo
	log      logger.Logger
}

// New constructs a Service.
func New(api *api.Client, store secrets.Store, settings *storage.SettingsRepo, log logger.Logger) *Service {
	return &Service{api: api, secrets: store, settings: settings, log: log}
}

// Validate is the pre-flight check called when the UI enables the
// Register button.
func Validate(r Request) error {
	if r.MonitoolURL == "" {
		return errors.New("monitoolUrl is required")
	}
	if r.ActivationKey == "" {
		return errors.New("activationKey is required")
	}
	if r.MachineName == "" {
		return errors.New("machineName is required")
	}
	return nil
}

// Register exchanges the activation key for a JWT and persists the
// result. The caller (Bindings) should restart background services
// afterwards.
func (s *Service) Register(ctx context.Context, r Request) (Result, error) {
	if err := Validate(r); err != nil {
		return Result{}, err
	}

	// Configure the API client with the monitool URL so the register call
	// resolves. Token is empty at this point — register endpoint is unauth.
	if err := s.api.Update(func(cfg *api.Config) {
		cfg.BaseURL = r.MonitoolURL
		cfg.Token = ""
	}); err != nil {
		return Result{}, err
	}

	resp, err := s.api.Register(ctx, api.RegisterRequest{
		ActivationKey: r.ActivationKey,
		MachineName:   r.MachineName,
	})
	if err != nil {
		return Result{}, fmt.Errorf("register: %w", err)
	}

	if err := s.secrets.Save(secrets.Credentials{
		CollectorID:    resp.CollectorID,
		Token:          resp.Token,
		TokenExpiresAt: resp.TokenExpiresAt,
		MonitoolURL:    r.MonitoolURL,
	}); err != nil {
		return Result{}, fmt.Errorf("store credentials: %w", err)
	}

	if err := s.api.Update(func(cfg *api.Config) {
		cfg.Token = resp.Token
		cfg.CollectorID = resp.CollectorID
	}); err != nil {
		return Result{}, err
	}

	// Persist the server-issued cadence so the discovery loop sees it
	// even before settings.json is regenerated.
	if err := s.persistServerSettings(resp.Settings); err != nil {
		s.log.Sync()
	}

	expiresAt, _ := time.Parse(time.RFC3339, resp.TokenExpiresAt)
	return Result{
		CollectorID:    resp.CollectorID,
		TokenExpiresAt: expiresAt,
		PollInterval:   resp.Settings.PollIntervalSeconds,
	}, nil
}

// Reset clears stored credentials and the in-memory token. The UI
// returns to onboarding state.
func (s *Service) Reset() error {
	if err := s.secrets.Clear(); err != nil {
		return err
	}
	return s.api.Update(func(cfg *api.Config) {
		cfg.Token = ""
		cfg.CollectorID = ""
	})
}

// persistServerSettings stores the registration-time settings block as
// JSON so we can re-read it without another API hit (currently only
// for diagnostics in the UI).
func (s *Service) persistServerSettings(rs api.RegisterSettings) error {
	raw, err := json.Marshal(rs)
	if err != nil {
		return err
	}
	return s.settings.Set("registration_settings", string(raw))
}
